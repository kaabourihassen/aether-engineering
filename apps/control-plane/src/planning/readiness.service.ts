import { Injectable, type OnModuleInit } from '@nestjs/common';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service.js';
import { ProblemException } from '../common/problem.js';
import type { Tx } from '../database/database.module.js';
import { type RepositoryRow, repositories, tasks } from '../database/schema.js';
import { WorkflowHooks } from '../workflow/policy-hooks.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import { PLANNING_ACTOR } from './planning.service.js';

/**
 * Readiness re-evaluation (IN-35, doc 12 T2/T19 "dependents re-evaluated"): the platform tries T2 for every PLANNING
 * task of a project whenever something a READY guard reads may have changed: a breakdown applied, an ADR decided, an
 * architecture run finished, a task merged or done. Guard refusals are the expected outcome for most tasks.
 */
@Injectable()
export class ReadinessService implements OnModuleInit {
  constructor(
    private readonly workflow: WorkflowService,
    private readonly hooks: WorkflowHooks,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    this.hooks.onRepositoryEnabled((tx, repo) => this.linkRepository(tx, repo));
    this.hooks.onApprovalDecided(async (tx, a) => {
      if (a.kind === 'architecture') await this.promote(tx, a.projectId);
    });
    this.hooks.onRunCompleted(async (tx, run) => {
      if (run.agentKey === 'tech-lead' && (run.purpose === 'architecture' || run.purpose === 'adr_revision') && run.projectId) await this.promote(tx, run.projectId);
    });
    this.hooks.onTaskTransitioned(async (tx, task) => {
      if (task.status === 'MERGED' || task.status === 'DONE') await this.promote(tx, task.projectId);
    });
  }

  /**
   * IN-129: a breakdown links a task to the project's repository only when exactly one is enabled. Tasks broken down
   * before that (none enabled yet) get it when the first one is enabled, if they have not started; with several, the
   * PO picks. Readiness is re-evaluated either way: repoEnabled may now hold.
   */
  private async linkRepository(tx: Tx, repo: RepositoryRow): Promise<void> {
    const enabled = await tx.select({ id: repositories.id }).from(repositories).where(and(eq(repositories.projectId, repo.projectId), eq(repositories.enabled, true)));
    if (enabled.length === 1 && enabled[0]!.id === repo.id) {
      const linked = await tx
        .update(tasks)
        .set({ repositoryId: repo.id, updatedAt: new Date(), version: sql`${tasks.version} + 1` })
        .where(and(eq(tasks.projectId, repo.projectId), eq(tasks.kind, 'task'), isNull(tasks.repositoryId), inArray(tasks.status, ['CREATED', 'PLANNING', 'READY'])))
        .returning({ id: tasks.id });
      if (linked.length > 0) {
        await this.audit.append(tx, {
          actor: PLANNING_ACTOR, action: 'tasks.repository_linked', projectId: repo.projectId, subject: { type: 'repository', id: repo.id },
          data: { repositoryId: repo.id, tasks: linked.map((t) => t.id) },
        });
      }
    }
    await this.promote(tx, repo.projectId);
  }

  /** Returns the ids of the tasks that became READY. */
  async promote(tx: Tx, projectId: string): Promise<string[]> {
    const planning = await tx
      .select({ id: tasks.id, version: tasks.version })
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), eq(tasks.kind, 'task'), eq(tasks.status, 'PLANNING')))
      .orderBy(tasks.key);
    const ready: string[] = [];
    for (const t of planning) {
      try {
        await this.workflow.transition({ taskId: t.id, to: 'READY', actor: PLANNING_ACTOR, expectedVersion: t.version, reason: 'readiness re-evaluated' }, tx);
        ready.push(t.id);
      } catch (e) {
        if (e instanceof ProblemException && e.getStatus() === 409) continue; // a READY guard still fails
        throw e;
      }
    }
    return ready;
  }
}
