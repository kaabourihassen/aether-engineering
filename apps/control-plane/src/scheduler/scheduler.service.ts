import { BudgetService } from '../budgets/budget.service.js';
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { AssignmentsService } from '../agents/assignments.service.js';
import type { Actor } from '../audit/audit-hash.js';
import { ProblemException } from '../common/problem.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import { agents, agentVersions, assignments, projects, type TaskStatus, tasks } from '../database/schema.js';
import { WorkflowHooks } from '../workflow/policy-hooks.js';
import { WorkflowService } from '../workflow/workflow.service.js';

export const SCHEDULER_ACTOR: Actor = { type: 'system', component: 'scheduler' };

/** Statuses in which an author holds one of its per-project slots (IN-36). */
const WORKING: readonly TaskStatus[] = [
  'ASSIGNED', 'IN_PROGRESS', 'IMPLEMENTATION_COMPLETE', 'PR_OPEN', 'IN_REVIEW', 'CHANGES_REQUESTED',
  'REVIEW_APPROVED', 'QA_IN_PROGRESS', 'QA_PASSED', 'QA_FAILED', 'AWAITING_HUMAN_APPROVAL',
];

interface Developer {
  id: string;
  key: string;
  roles: string[];
  maxPerProject: number;
}

/**
 * The scheduler (doc 05 §4 task.ready → developer matching required_role, doc 12 T3, IN-36): assigns READY tasks of
 * active projects to an enabled developer agent with a free per-project slot, by priority then age, and moves them to
 * ASSIGNED. It never starts runs: ASSIGNED → IN_PROGRESS needs a workspace (M3). Budget checks wait for project budgets.
 */
@Injectable()
export class SchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SchedulerService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly budgets: BudgetService,
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly assignments: AssignmentsService,
    private readonly workflow: WorkflowService,
    private readonly hooks: WorkflowHooks,
  ) {}

  onModuleInit(): void {
    this.hooks.onEffect('scheduler.notify', async () => {
      await this.tick();
    });
    if (!this.config.BACKGROUND_JOBS) return;
    this.timer = setInterval(() => {
      this.tick().catch((e: unknown) => this.logger.error(`scheduler tick failed: ${String(e)}`));
    }, this.config.SCHEDULER_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<{ assigned: { taskId: string; agentKey: string }[] }> {
    return this.db.transaction(async (tx) => {
      // One scheduler at a time across processes; a concurrent tick waits, then sees the work already done.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('aether.scheduler'))`);
      const developers = await this.developers(tx);
      const ready = await tx
        .select({ id: tasks.id, projectId: tasks.projectId, requiredRole: tasks.requiredRole, version: tasks.version })
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(and(eq(tasks.kind, 'task'), eq(tasks.status, 'READY'), eq(projects.status, 'active')))
        .orderBy(asc(tasks.priority), asc(tasks.createdAt), asc(tasks.id));
      const load = new Map<string, number>(); // `${projectId}:${agentId}` → working tasks
      const assigned: { taskId: string; agentKey: string }[] = [];
      for (const task of ready) {
        // doc 12 T3 "budget available" (M7c, TH10): a task whose task or project budget is spent waits READY.
        if ((await this.budgets.state(tx, task.projectId, task.id)).exhausted) continue;
        const candidates = developers.filter((d) => task.requiredRole !== null && d.roles.includes(task.requiredRole));
        let chosen: Developer | undefined;
        for (const d of candidates) {
          if ((await this.loadOf(tx, load, task.projectId, d)) < d.maxPerProject) {
            chosen = d;
            break;
          }
        }
        if (!chosen) continue;
        try {
          await tx.transaction(async (sp) => {
            await this.assignments.assign(task.id, chosen.key, 'author', SCHEDULER_ACTOR, sp);
            await this.workflow.transition({ taskId: task.id, to: 'ASSIGNED', actor: SCHEDULER_ACTOR, expectedVersion: task.version, reason: `assigned to ${chosen.key}` }, sp);
          });
        } catch (e) {
          // A guard or a conflicting assignment: leave the task READY for the next tick.
          if (e instanceof ProblemException && e.getStatus() < 500) {
            this.logger.warn(`scheduler: ${task.id} not assigned to ${chosen.key}: ${e.message}`);
            continue;
          }
          throw e;
        }
        load.set(`${task.projectId}:${chosen.id}`, (load.get(`${task.projectId}:${chosen.id}`) ?? 0) + 1);
        assigned.push({ taskId: task.id, agentKey: chosen.key });
      }
      return { assigned };
    });
  }

  private async developers(tx: Tx): Promise<Developer[]> {
    const rows = await tx
      .select({ id: agents.id, key: agents.key, definition: agentVersions.definition })
      .from(agents)
      .innerJoin(agentVersions, eq(agentVersions.id, agents.activeVersionId))
      .where(and(eq(agents.enabled, true), eq(agents.roleClass, 'developer')))
      .orderBy(asc(agents.key));
    return rows.map((r) => {
      const def = r.definition as { activation?: { when?: Record<string, string> }[]; concurrency?: { max_per_project?: number } };
      return {
        id: r.id,
        key: r.key,
        roles: (def.activation ?? []).map((a) => a.when?.['task.required_role']).filter((x): x is string => !!x),
        maxPerProject: def.concurrency?.max_per_project ?? 1,
      };
    });
  }

  private async loadOf(tx: Tx, cache: Map<string, number>, projectId: string, d: Developer): Promise<number> {
    const key = `${projectId}:${d.id}`;
    if (!cache.has(key)) {
      const [{ n }] = (await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(assignments)
        .innerJoin(tasks, eq(tasks.id, assignments.taskId))
        .where(and(eq(assignments.agentId, d.id), eq(assignments.role, 'author'), eq(assignments.active, true), eq(tasks.projectId, projectId), inArray(tasks.status, [...WORKING])))) as [{ n: number }];
      cache.set(key, n);
    }
    return cache.get(key)!;
  }
}
