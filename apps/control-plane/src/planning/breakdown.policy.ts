import type { AgentRunResult, ProjectPlan, TaskBreakdown } from '@aether/contracts';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import type { Tx } from '../database/database.module.js';
import { type AgentRunRow, agentRuns, projectPlans, repositories, taskDependencies, tasks } from '../database/schema.js';
import { TasksService } from '../tasks/tasks.service.js';
import { type RunError, WorkflowHooks } from '../workflow/policy-hooks.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import { validateTaskBreakdown } from './plan-validator.js';
import { PlanRunsService } from './plan-runs.service.js';
import { invalidOutput, outputErrors } from './planning.policy.js';
import { PLANNING_ACTOR } from './planning.service.js';
import { ReadinessService } from './readiness.service.js';

/**
 * TL task breakdown policy (doc 05 §4 story → TL, M2 AC 5): a valid breakdown becomes tasks (CREATED → PLANNING via
 * T1) with criteria, required_role and the story's repository; readiness is then re-evaluated and the next story's
 * breakdown starts. An invalid one creates nothing and is retried up to PLAN_MAX_ATTEMPTS (IN-33).
 */
@Injectable()
export class BreakdownPolicy implements OnModuleInit {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly hooks: WorkflowHooks,
    private readonly planRuns: PlanRunsService,
    private readonly tasks: TasksService,
    private readonly workflow: WorkflowService,
    private readonly readiness: ReadinessService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    this.hooks.onRunCompleting((tx, run, result) => this.onBreakdownCompleting(tx, run, result));
  }

  private async onBreakdownCompleting(tx: Tx, run: AgentRunRow, result: AgentRunResult): Promise<{ error?: RunError } | void> {
    if (run.agentKey !== 'tech-lead' || run.purpose !== 'breakdown') return;
    const planId = (run.input as { planId?: string }).planId;
    const [plan] = planId ? await tx.select().from(projectPlans).where(eq(projectPlans.id, planId)).for('update') : [];
    const storyRef = plan && Object.entries(plan.taskMap).find(([, id]) => id === run.taskId)?.[0];
    if (plan?.status !== 'approved' || !storyRef || !run.taskId) {
      return { error: { class: 'FATAL', code: 'STORY_NOT_FOUND', message: 'The breakdown run names no story of an approved plan' } };
    }
    const storyId = run.taskId;
    const [existing] = await tx.select({ n: sql<number>`count(*)::int` }).from(tasks).where(and(eq(tasks.parentId, storyId), eq(tasks.kind, 'task')));
    if ((existing?.n ?? 0) > 0) return { error: { class: 'FATAL', code: 'STORY_ALREADY_BROKEN_DOWN', message: 'The story already has tasks' } };

    const { value: breakdown, errors } = outputErrors<TaskBreakdown>('TaskBreakdown', result.output, (b) => validateTaskBreakdown(b, storyId));
    if (!breakdown || errors.length > 0) {
      const attempts = (await this.planRuns.count(tx, `breakdown:${storyId}`, sql`${agentRuns.error}->>'code' = 'BREAKDOWN_INVALID'`)) + 1;
      if (attempts < this.config.PLAN_MAX_ATTEMPTS) {
        await this.planRuns.startBreakdown(tx, plan, storyRef, { previousErrors: errors }, PLANNING_ACTOR);
      } else {
        await this.audit.append(tx, { actor: PLANNING_ACTOR, action: 'breakdown.failed', projectId: plan.projectId, subject: { type: 'task', id: storyId }, data: { attempts, errors } });
        await this.planRuns.startNextBreakdown(tx, plan.id, PLANNING_ACTOR, run.id);
      }
      return { error: invalidOutput('BREAKDOWN_INVALID', errors) };
    }

    const [story] = await tx.select({ priority: tasks.priority }).from(tasks).where(eq(tasks.id, storyId));
    // The project's repository, when it has exactly one enabled (otherwise the PO picks; READY waits on repoEnabled).
    const repos = await tx.select({ id: repositories.id }).from(repositories).where(and(eq(repositories.projectId, plan.projectId), eq(repositories.enabled, true)));
    const repositoryId = repos.length === 1 ? repos[0]!.id : undefined;
    const ids = new Map<string, { id: string; version: number }>();
    for (const t of breakdown.tasks) {
      const row = await this.tasks.create(
        plan.projectId,
        {
          kind: 'task', title: t.title, description: t.objective, type: t.type, requiredRole: t.requiredRole, parentId: storyId,
          priority: story!.priority, ...(repositoryId ? { repositoryId } : {}),
          criteria: t.acceptanceCriteria.map((text, i) => ({ ref: `AC-${i + 1}`, text })),
          spec: { planRef: t.ref, objective: t.objective, likelyPaths: t.likelyPaths, contractRefs: t.contractRefs, testExpectations: t.testExpectations, estimatedSize: t.estimatedSize, runId: run.id },
        },
        PLANNING_ACTOR,
        tx,
      );
      ids.set(t.ref, { id: row.id, version: row.version });
    }
    for (const t of breakdown.tasks) {
      for (const dep of t.dependsOn) await tx.insert(taskDependencies).values({ taskId: ids.get(t.ref)!.id, dependsOnId: ids.get(dep)!.id });
    }
    // Review I3: the story's first tasks wait for the last tasks of the stories it depends on. Breakdowns run in
    // dependency order, so those exist unless their breakdown failed (then the PO links them by hand).
    const roots = breakdown.tasks.filter((t) => t.dependsOn.length === 0).map((t) => ids.get(t.ref)!.id);
    const storyPlan = (plan.plan as ProjectPlan).epics.flatMap((e) => e.stories).find((s) => s.ref === storyRef)!;
    for (const depRef of storyPlan.dependsOn) {
      const depStoryId = plan.taskMap[depRef];
      if (!depStoryId) continue;
      const leaves = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(
          eq(tasks.parentId, depStoryId), eq(tasks.kind, 'task'),
          sql`NOT EXISTS (SELECT 1 FROM task_dependencies d JOIN tasks x ON x.id = d.task_id WHERE d.depends_on_id = ${tasks.id} AND x.parent_id = ${depStoryId})`,
        ));
      for (const taskId of roots) for (const leaf of leaves) await tx.insert(taskDependencies).values({ taskId, dependsOnId: leaf.id });
    }
    for (const { id, version } of ids.values()) {
      await this.workflow.transition({ taskId: id, to: 'PLANNING', actor: PLANNING_ACTOR, expectedVersion: version, runId: run.id }, tx);
    }
    await this.audit.append(tx, {
      actor: PLANNING_ACTOR, action: 'breakdown.applied', projectId: plan.projectId, subject: { type: 'task', id: storyId },
      data: { runId: run.id, tasks: [...ids.values()].map((v) => v.id), repositoryId: repositoryId ?? null, plan: (plan.plan as ProjectPlan).summary },
    });
    await this.readiness.promote(tx, plan.projectId);
    await this.planRuns.startNextBreakdown(tx, plan.id, PLANNING_ACTOR, run.id);
  }
}
