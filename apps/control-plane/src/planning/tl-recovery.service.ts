import type { ProjectPlan } from '@aether/contracts';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { AuditService } from '../audit/audit.service.js';
import { problems } from '../common/problem.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import { type AgentRunRow, agentRuns, approvals, type ProjectPlanRow, projectPlans, tasks } from '../database/schema.js';
import { retryOnConflict } from '../database/tx-retry.js';
import { WorkflowHooks } from '../workflow/policy-hooks.js';
import { keyPrefix, PlanRunsService, storiesInOrder } from './plan-runs.service.js';
import { PLANNING_ACTOR } from './planning.service.js';

/** Final statuses of a run that did not succeed. */
const ENDED = ['FAILED', 'NEEDS_HUMAN', 'BLOCKED', 'CANCELLED', 'LOST'] as const;
/** Failures the completing policies already handled (retry or move on, IN-33): nothing more to do here. */
const HANDLED = new Set(['ARCHITECTURE_INVALID', 'BREAKDOWN_INVALID', 'STORY_ALREADY_BROKEN_DOWN', 'STORY_NOT_FOUND', 'PLAN_NOT_APPROVED']);

export interface ResumeResult {
  planId: string;
  step: 'architecture' | 'breakdown';
  runId: string;
}

/**
 * Review C1: a TL run of an approved plan that ends without success (runtime failure, NEEDS_HUMAN, lost for good,
 * cancelled) never stalls the plan silently. A failed run is retried up to PLAN_MAX_ATTEMPTS; then a breakdown moves on
 * to the next story (`breakdown.failed`), and an architecture stops (`architecture.failed`) until the PO resumes it.
 * A cancelled run is not retried. `resume` restarts whatever step of a plan stopped.
 */
@Injectable()
export class TlRecoveryService implements OnModuleInit {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DB) private readonly db: Db,
    private readonly hooks: WorkflowHooks,
    private readonly planRuns: PlanRunsService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    this.hooks.onRunCompleted((tx, run) => this.onTlRunEnded(tx, run));
  }

  private async onTlRunEnded(tx: Tx, run: AgentRunRow): Promise<void> {
    if (run.agentKey !== 'tech-lead' || (run.purpose !== 'architecture' && run.purpose !== 'breakdown')) return;
    if (!(ENDED as readonly string[]).includes(run.status)) return;
    const error = run.error as { code?: string; message?: string } | null;
    if (error?.code && HANDLED.has(error.code)) return;
    const planId = (run.input as { planId?: string }).planId;
    const [plan] = planId ? await tx.select().from(projectPlans).where(eq(projectPlans.id, planId)).for('update') : [];
    if (plan?.status !== 'approved') return;

    const previousFailure = { status: run.status, code: error?.code ?? null, message: error?.message ?? null };
    // M7c: a run refused for budget would be refused again: no retry; the failure is audited, the PO resumes the plan.
    const retry = run.status !== 'CANCELLED' && error?.code !== 'BUDGET_EXCEEDED';
    if (run.purpose === 'architecture') {
      const prefix = `architecture:${plan.id}`;
      if ((await this.planRuns.unfinished(tx, prefix)) > 0) return;
      const failed = await this.planRuns.count(tx, prefix, sql`${inArray(agentRuns.status, [...ENDED])}`);
      if (retry && failed < this.config.PLAN_MAX_ATTEMPTS) {
        const feedback = (run.input as { feedback?: string }).feedback;
        if (await this.planRuns.startArchitecture(tx, plan, { ...(feedback ? { feedback } : {}), previousFailure }, PLANNING_ACTOR)) return;
      }
      await this.audit.append(tx, {
        actor: PLANNING_ACTOR, action: 'architecture.failed', projectId: plan.projectId, subject: { type: 'project_plan', id: plan.id },
        data: { runId: run.id, attempts: failed, lastFailure: previousFailure },
      });
      return;
    }

    const storyId = run.taskId!;
    const storyRef = Object.entries(plan.taskMap).find(([, id]) => id === storyId)?.[0];
    if (!storyRef) return;
    const prefix = `breakdown:${storyId}`;
    if ((await this.planRuns.unfinished(tx, prefix)) > 0) return;
    const failed = await this.planRuns.count(tx, prefix, sql`${inArray(agentRuns.status, [...ENDED])}`);
    if (retry && failed < this.config.PLAN_MAX_ATTEMPTS && (await this.planRuns.startBreakdown(tx, plan, storyRef, { previousFailure }, PLANNING_ACTOR))) return;
    await this.audit.append(tx, {
      actor: PLANNING_ACTOR, action: 'breakdown.failed', projectId: plan.projectId, subject: { type: 'task', id: storyId },
      data: { runId: run.id, attempts: failed, lastFailure: previousFailure },
    });
    await this.planRuns.startNextBreakdown(tx, plan.id, PLANNING_ACTOR, run.id);
  }

  /** `POST /projects/{id}/plans/{planId}/resume`: restarts the architecture, else the first story without tasks. */
  async resume(projectId: string, planId: string, actor: Actor): Promise<ResumeResult> {
    return retryOnConflict(() =>
      this.db.transaction(async (tx) => {
        const [plan] = await tx.select().from(projectPlans).where(and(eq(projectPlans.id, planId), eq(projectPlans.projectId, projectId))).for('update');
        if (!plan) throw problems.notFound('Plan');
        if (plan.status !== 'approved') throw problems.conflict('INVALID_TRANSITION', `The plan is ${plan.status}, not approved`);
        const stories = storiesInOrder(plan.plan as ProjectPlan);
        const prefixes = [`architecture:${plan.id}`, ...stories.map((s) => `breakdown:${plan.taskMap[s.ref]}`)];
        for (const p of prefixes) {
          if ((await this.planRuns.unfinished(tx, p)) > 0) throw problems.conflict('INVALID_TRANSITION', 'A Tech Lead run of this plan is still running');
        }
        const [{ pending }] = (await tx
          .select({ pending: sql<number>`count(*)::int` })
          .from(approvals)
          .where(and(eq(approvals.kind, 'architecture'), eq(approvals.status, 'pending'), sql`${approvals.details}->>'planId' = ${plan.id}`))) as [{ pending: number }];
        if (pending > 0) throw problems.conflict('INVALID_TRANSITION', 'ADRs of this plan await a decision');

        const { step, run } = await this.restart(tx, plan, stories, actor);
        if (!run) throw problems.conflict('POLICY_DENIED', 'The tech-lead agent is disabled: enable it to resume the plan');
        await this.audit.append(tx, { actor, action: 'plan.resumed', projectId, subject: { type: 'project_plan', id: plan.id }, data: { step, runId: run.id } });
        return { planId: plan.id, step, runId: run.id };
      }),
    );
  }

  private async restart(tx: Tx, plan: ProjectPlanRow, stories: ReturnType<typeof storiesInOrder>, actor: Actor) {
    const [latest] = await tx.select().from(agentRuns).where(keyPrefix(`architecture:${plan.id}`)).orderBy(desc(agentRuns.queuedAt)).limit(1);
    if (latest?.status !== 'SUCCEEDED') {
      const feedback = (latest?.input as { feedback?: string } | undefined)?.feedback;
      return { step: 'architecture' as const, run: await this.planRuns.startArchitecture(tx, plan, feedback ? { feedback } : {}, actor) };
    }
    for (const s of stories) {
      const [{ n }] = (await tx.select({ n: sql<number>`count(*)::int` }).from(tasks).where(and(eq(tasks.parentId, plan.taskMap[s.ref]!), eq(tasks.kind, 'task')))) as [{ n: number }];
      if (n === 0) return { step: 'breakdown' as const, run: await this.planRuns.startBreakdown(tx, plan, s.ref, {}, actor) };
    }
    throw problems.conflict('INVALID_TRANSITION', 'Every story of this plan is broken down');
  }
}
