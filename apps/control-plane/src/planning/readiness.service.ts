import { Injectable, type OnModuleInit } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { ProblemException } from '../common/problem.js';
import type { Tx } from '../database/database.module.js';
import { tasks } from '../database/schema.js';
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
  ) {}

  onModuleInit(): void {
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
