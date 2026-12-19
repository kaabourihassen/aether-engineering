import { type AgentRunResult, assertContract, ContractViolationError, type ProjectPlan } from '@aether/contracts';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { ApprovalsService } from '../approvals/approvals.service.js';
import { AuditService } from '../audit/audit.service.js';
import { newId } from '../common/ids.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import type { Tx } from '../database/database.module.js';
import { type AgentRunRow, agentRuns, type ApprovalRow, projectPlans, requirementDocuments } from '../database/schema.js';
import { type RunError, WorkflowHooks } from '../workflow/policy-hooks.js';
import { validateProjectPlan } from './plan-validator.js';
import { PLANNING_ACTOR, PlanningService } from './planning.service.js';

const MESSAGE_MAX = 4000; // RunError.message maxLength (runs.schema.json)

/** Schema check first (the runtime's check is not trusted), then the IN-33 semantic checks. */
export function outputErrors<T>(contract: 'ProjectPlan' | 'TaskBreakdown' | 'ArchitectureProposal', output: unknown, semantic: (o: T) => string[]): { value?: T; errors: string[] } {
  try {
    const value = assertContract(contract, output) as T;
    return { value, errors: semantic(value) };
  } catch (e) {
    if (e instanceof ContractViolationError) return { errors: [e.message] };
    throw e;
  }
}

export const invalidOutput = (code: string, errors: string[]): RunError => ({
  class: 'OUTPUT_SCHEMA_VIOLATION',
  code,
  message: errors.join('\n').slice(0, MESSAGE_MAX),
});

/**
 * PM plan policy (doc 05 §4, IN-33): a completed PM run's plan is validated; a valid plan goes to the PO as a
 * `plan` approval, an invalid one fails the run and is re-planned at most PLAN_MAX_ATTEMPTS times.
 * A rejected plan is re-planned with the PO's note. Approval is handled by the architecture policy (Task 3).
 */
@Injectable()
export class PlanningPolicy implements OnModuleInit {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly hooks: WorkflowHooks,
    private readonly planning: PlanningService,
    private readonly approvals: ApprovalsService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    this.hooks.onRunCompleting((tx, run, result) => this.onPlanCompleting(tx, run, result));
    this.hooks.onApprovalDecided((tx, approval) => this.onPlanRejected(tx, approval));
  }

  private async onPlanCompleting(tx: Tx, run: AgentRunRow, result: AgentRunResult): Promise<{ error?: RunError } | void> {
    if (run.agentKey !== 'project-manager' || run.purpose !== 'plan') return;
    const documentId = (run.input as { requirements?: { documentId?: string } }).requirements?.documentId;
    const [doc] = documentId ? await tx.select().from(requirementDocuments).where(eq(requirementDocuments.id, documentId)).for('update') : [];
    if (!doc) return { error: { class: 'FATAL', code: 'REQUIREMENTS_NOT_FOUND', message: 'The run names no requirements document' } };
    if (doc.status !== 'submitted') {
      return { error: { class: 'FATAL', code: 'REQUIREMENTS_SUPERSEDED', message: `Requirements revision ${doc.revision} is ${doc.status}: this plan is discarded` } };
    }

    const { value: plan, errors } = outputErrors<ProjectPlan>('ProjectPlan', result.output, (p) => validateProjectPlan(p, doc.requirementRefs));
    if (!plan || errors.length > 0) {
      const [{ n }] = (await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(agentRuns)
        .where(and(sql`${agentRuns.idempotencyKey} LIKE ${`workflow:plan:${doc.id}:%`}`, sql`${agentRuns.error}->>'code' = 'PLAN_INVALID'`))) as [{ n: number }];
      const attempts = n + 1; // this run's failure is not written yet
      if (attempts < this.config.PLAN_MAX_ATTEMPTS) {
        await this.planning.startPlanRun(tx, doc, { previousErrors: errors }, PLANNING_ACTOR);
      } else {
        await this.audit.append(tx, {
          actor: PLANNING_ACTOR, action: 'plan.failed', projectId: doc.projectId, subject: { type: 'requirement_document', id: doc.id },
          data: { revision: doc.revision, attempts, errors },
        });
      }
      return { error: invalidOutput('PLAN_INVALID', errors) };
    }

    const planId = newId();
    const attempt = Number(run.idempotencyKey.split(':').pop()) || 1;
    await tx.insert(projectPlans).values({ id: planId, projectId: doc.projectId, requirementDocumentId: doc.id, runId: run.id, attempt, plan });
    const stories = plan.epics.reduce((n, e) => n + e.stories.length, 0);
    const approval = await this.approvals.request(tx, {
      projectId: doc.projectId,
      kind: 'plan',
      subjectType: 'project_plan',
      subjectId: planId,
      summary: `Plan for "${doc.title}" revision ${doc.revision}: ${plan.epics.length} epics, ${stories} stories`,
      details: { planId, requirementDocumentId: doc.id, revision: doc.revision, summary: plan.summary, openQuestions: plan.openQuestions, risks: plan.risks },
      requestedBy: { type: 'agent', agent: `${run.agentKey}@${run.agentVersion}`, runId: run.id },
    });
    await tx.update(projectPlans).set({ approvalId: approval.id }).where(eq(projectPlans.id, planId));
    await tx.update(requirementDocuments).set({ approvalId: approval.id }).where(eq(requirementDocuments.id, doc.id));
    await this.audit.append(tx, {
      actor: PLANNING_ACTOR, action: 'plan.submitted', projectId: doc.projectId, subject: { type: 'project_plan', id: planId },
      data: { revision: doc.revision, runId: run.id, approvalId: approval.id, epics: plan.epics.length, stories },
    });
  }

  private async onPlanRejected(tx: Tx, approval: ApprovalRow): Promise<void> {
    if (approval.kind !== 'plan' || approval.status !== 'rejected') return;
    const [plan] = await tx.update(projectPlans).set({ status: 'rejected' }).where(eq(projectPlans.approvalId, approval.id)).returning();
    if (!plan) return;
    const [doc] = await tx.select().from(requirementDocuments).where(eq(requirementDocuments.id, plan.requirementDocumentId));
    if (doc?.status !== 'submitted') return;
    await this.planning.startPlanRun(tx, doc, { feedback: approval.decisionNote ?? 'The plan was rejected without a note.', previousPlan: plan.plan }, PLANNING_ACTOR);
  }
}
