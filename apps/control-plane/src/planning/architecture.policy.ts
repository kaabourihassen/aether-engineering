import type { AgentRunResult, ArchitectureProposal, ProjectPlan } from '@aether/contracts';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { ApprovalsService } from '../approvals/approvals.service.js';
import { problems } from '../common/problem.js';
import { AuditService } from '../audit/audit.service.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import type { Tx } from '../database/database.module.js';
import { type AgentRunRow, agentRuns, type ApprovalRow, approvals, memoryDocuments, projectPlans, projects, requirementDocuments, tasks } from '../database/schema.js';
import { MemoryService } from '../memory/memory.service.js';
import { TasksService } from '../tasks/tasks.service.js';
import { type RunError, WorkflowHooks } from '../workflow/policy-hooks.js';
import { PlanRunsService } from './plan-runs.service.js';
import { invalidOutput, outputErrors } from './planning.policy.js';
import { PLANNING_ACTOR } from './planning.service.js';

const TL_DISABLED = (what: string) => problems.conflict('POLICY_DENIED', `The tech-lead agent is disabled: enable it to ${what}`);
const list = (items: string[]) => (items.length ? items.map((i) => `- ${i}`).join('\n') : '- none');

export function renderArchitecture(projectName: string, p: ArchitectureProposal): string {
  return [
    `# Architecture — ${projectName}`, '', p.overview, '',
    '## Components', ...p.components.map((c) => `- **${c.name}**: ${c.responsibility} (interfaces: ${c.interfaces.join(', ') || 'none'})`), '',
    '## API contracts', ...p.apiContracts.map((a) => `- **${a.name}** ${a.method ?? ''} ${a.path ?? ''} — request: ${a.request}; response: ${a.response}; errors: ${a.errors.join(', ') || 'none'}`), '',
    '## Data models', ...p.dataModels.map((m) => `- **${m.name}**${m.migrationsNeeded ? ' (migration)' : ''}: ${m.fields.map((f) => `${f.name} ${f.type} — ${f.description}`).join('; ')}`), '',
    '## Risks', list(p.risks), '', '## Open questions', list(p.openQuestions), '',
  ].join('\n');
}

export function renderAdr(adr: ArchitectureProposal['adrDrafts'][number]): string {
  return [`# ADR: ${adr.title}`, '', '## Context', adr.context, '', '## Decision', adr.decision, '', '## Alternatives', list(adr.alternatives), '', '## Consequences', list(adr.consequences), ''].join('\n');
}

/**
 * Plan approval → epics/stories → TL architecture → ADR approvals → first breakdown (doc 05 §4, IN-31, IN-35).
 * ADR drafts are proposed project memory (kind adr), each with an `architecture` approval; a rejected ADR sends the
 * TL back to revise. Architecture is accepted once nothing is pending and no revision runs: breakdowns then start.
 */
@Injectable()
export class ArchitecturePolicy implements OnModuleInit {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly hooks: WorkflowHooks,
    private readonly planRuns: PlanRunsService,
    private readonly approvals: ApprovalsService,
    private readonly tasks: TasksService,
    private readonly memory: MemoryService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    this.hooks.onApprovalDecided((tx, a) => this.onPlanApproved(tx, a));
    this.hooks.onRunCompleting((tx, run, result) => this.onArchitectureCompleting(tx, run, result));
    this.hooks.onApprovalDecided((tx, a) => this.onAdrDecided(tx, a));
  }

  private async onPlanApproved(tx: Tx, approval: ApprovalRow): Promise<void> {
    if (approval.kind !== 'plan' || approval.status !== 'approved') return;
    const [plan] = await tx
      .update(projectPlans)
      .set({ status: 'approved' })
      .where(and(eq(projectPlans.approvalId, approval.id), eq(projectPlans.status, 'pending')))
      .returning();
    if (!plan) return;
    await tx.update(requirementDocuments).set({ status: 'approved' }).where(eq(requirementDocuments.id, plan.requirementDocumentId));

    // doc 12 §1: epics and stories are outside the task state machine; they carry the plan approval (T1 of their tasks).
    const body = plan.plan as ProjectPlan;
    const taskMap: Record<string, string> = {};
    for (const epic of body.epics) {
      const e = await this.tasks.create(plan.projectId, { kind: 'epic', title: epic.title, description: epic.description, priority: epic.priority }, PLANNING_ACTOR, tx);
      taskMap[epic.ref] = e.id;
      for (const story of epic.stories) {
        const s = await this.tasks.create(
          plan.projectId,
          {
            kind: 'story', title: story.title, description: story.userStory, parentId: e.id, priority: story.priority,
            criteria: story.acceptanceCriteria, spec: { planId: plan.id, planRef: story.ref, dependsOn: story.dependsOn },
          },
          PLANNING_ACTOR,
          tx,
        );
        taskMap[story.ref] = s.id;
      }
    }
    await tx.update(tasks).set({ planApprovalId: approval.id }).where(inArray(tasks.id, Object.values(taskMap)));
    const [approved] = await tx.update(projectPlans).set({ taskMap }).where(eq(projectPlans.id, plan.id)).returning();
    await this.audit.append(tx, {
      actor: PLANNING_ACTOR, action: 'plan.approved', projectId: plan.projectId, subject: { type: 'project_plan', id: plan.id },
      data: { approvalId: approval.id, epics: body.epics.length, stories: Object.keys(taskMap).length - body.epics.length },
    });
    // Review C1: like a submit with the PM disabled, the decision is refused (and rolled back) rather than stalled.
    if (!(await this.planRuns.startArchitecture(tx, approved!, {}, PLANNING_ACTOR))) throw TL_DISABLED('approve the plan');
  }

  private async onArchitectureCompleting(tx: Tx, run: AgentRunRow, result: AgentRunResult): Promise<{ error?: RunError } | void> {
    if (run.agentKey !== 'tech-lead' || run.purpose !== 'architecture') return;
    const planId = (run.input as { planId?: string }).planId;
    const [plan] = planId ? await tx.select().from(projectPlans).where(eq(projectPlans.id, planId)).for('update') : [];
    if (plan?.status !== 'approved') return { error: { class: 'FATAL', code: 'PLAN_NOT_APPROVED', message: 'The architecture run names no approved plan' } };

    const { value: proposal, errors } = outputErrors<ArchitectureProposal>('ArchitectureProposal', result.output, () => []);
    if (!proposal || errors.length > 0) {
      const attempts = (await this.planRuns.count(tx, `architecture:${plan.id}`, sql`${agentRuns.error}->>'code' = 'ARCHITECTURE_INVALID'`)) + 1;
      if (attempts < this.config.PLAN_MAX_ATTEMPTS) await this.planRuns.startArchitecture(tx, plan, { previousErrors: errors }, PLANNING_ACTOR);
      else await this.audit.append(tx, { actor: PLANNING_ACTOR, action: 'architecture.failed', projectId: plan.projectId, subject: { type: 'project_plan', id: plan.id }, data: { attempts, errors } });
      return { error: invalidOutput('ARCHITECTURE_INVALID', errors) };
    }

    // A revision replaces the earlier proposal: its undecided ADRs are withdrawn.
    const stale = await tx
      .select()
      .from(approvals)
      .where(and(eq(approvals.kind, 'architecture'), eq(approvals.status, 'pending'), sql`${approvals.details}->>'planId' = ${plan.id}`));
    for (const a of stale) {
      await this.approvals.supersede(tx, a.id, PLANNING_ACTOR, 'the architecture was revised');
      await this.memory.setStatus(a.subjectId, 'archived', PLANNING_ACTOR, tx);
    }

    const [project] = await tx.select({ name: projects.name }).from(projects).where(eq(projects.id, plan.projectId));
    const [current] = await tx
      .select({ id: memoryDocuments.id })
      .from(memoryDocuments)
      .where(and(eq(memoryDocuments.projectId, plan.projectId), eq(memoryDocuments.kind, 'architecture'), eq(memoryDocuments.status, 'active')));
    const source = { type: 'agent_run', runId: run.id, planId: plan.id };
    const overview = await this.memory.createDocument(
      {
        scope: 'project', projectId: plan.projectId, kind: 'architecture', title: `Architecture — ${project!.name}`,
        bodyMd: renderArchitecture(project!.name, proposal), source, pinned: true, ...(current ? { supersedesId: current.id } : {}),
      },
      PLANNING_ACTOR,
      tx,
    );
    const requestedBy = { type: 'agent' as const, agent: `${run.agentKey}@${run.agentVersion}`, runId: run.id };
    for (const adr of proposal.adrDrafts) {
      const doc = await this.memory.createDocument(
        { scope: 'project', projectId: plan.projectId, kind: 'adr', title: `ADR: ${adr.title}`, bodyMd: renderAdr(adr), source, status: 'proposed' },
        PLANNING_ACTOR,
        tx,
      );
      const approval = await this.approvals.request(tx, {
        projectId: plan.projectId, kind: 'architecture', subjectType: 'memory_document', subjectId: doc.id, summary: `ADR: ${adr.title}`,
        details: { planId: plan.id, runId: run.id, adr }, requestedBy,
      });
      await tx.update(memoryDocuments).set({ approvalId: approval.id }).where(eq(memoryDocuments.id, doc.id));
    }
    await this.audit.append(tx, {
      actor: PLANNING_ACTOR, action: 'architecture.proposed', projectId: plan.projectId, subject: { type: 'project_plan', id: plan.id },
      data: { runId: run.id, overviewDocumentId: overview.id, adrs: proposal.adrDrafts.map((a) => a.title) },
    });
    await this.whenArchitectureAccepted(tx, plan.id, run.id);
  }

  /**
   * An ADR decision. Once every ADR of the same proposal is decided and any was rejected, one revision starts with
   * all the PO's notes (review I5): a revision per rejection would each see half the feedback and discard decisions.
   */
  private async onAdrDecided(tx: Tx, approval: ApprovalRow): Promise<void> {
    if (approval.kind !== 'architecture' || approval.subjectType !== 'memory_document') return;
    if (approval.status !== 'approved' && approval.status !== 'rejected') return;
    if ((approval.details as { revision?: unknown }).revision) return; // IN-128: AdrRevisionPolicy owns revisions
    const { planId, runId } = approval.details as { planId?: string; runId?: string };
    await this.memory.setStatus(approval.subjectId, approval.status === 'approved' ? 'active' : 'archived', PLANNING_ACTOR, tx);
    const [plan] = planId ? await tx.select().from(projectPlans).where(eq(projectPlans.id, planId)).for('update') : [];
    if (!plan) return;
    const proposal = await tx
      .select()
      .from(approvals)
      .where(and(eq(approvals.kind, 'architecture'), sql`${approvals.details}->>'runId' = ${runId ?? ''}`));
    const rejected = proposal.filter((a) => a.status === 'rejected');
    const settled = !proposal.some((a) => a.status === 'pending');
    if (settled && rejected.length > 0 && (await this.planRuns.unfinished(tx, `architecture:${plan.id}`)) === 0) {
      const notes = rejected.map((a) => {
        const adr = (a.details as { adr?: { title?: string } }).adr;
        return `The PO rejected ADR "${adr?.title ?? a.summary}": ${a.decisionNote ?? 'no note given'}`;
      });
      if (!(await this.planRuns.startArchitecture(tx, plan, { feedback: notes.join('\n') }, PLANNING_ACTOR))) throw TL_DISABLED('reject an ADR');
    }
    await this.whenArchitectureAccepted(tx, plan.id);
  }

  /** Architecture is accepted when no ADR of the plan is pending and no architecture run of it is unfinished. */
  private async whenArchitectureAccepted(tx: Tx, planId: string, completingRunId?: string): Promise<void> {
    const [{ n }] = (await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(approvals)
      .where(and(eq(approvals.kind, 'architecture'), eq(approvals.status, 'pending'), sql`${approvals.details}->>'planId' = ${planId}`))) as [{ n: number }];
    if (n > 0 || (await this.planRuns.unfinished(tx, `architecture:${planId}`, completingRunId)) > 0) return;
    await this.planRuns.startNextBreakdown(tx, planId, PLANNING_ACTOR);
  }
}
