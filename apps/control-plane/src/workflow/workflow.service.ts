import { Inject, Injectable } from '@nestjs/common';
import { asc, eq, sql } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { AuditService } from '../audit/audit.service.js';
import { newId } from '../common/ids.js';
import { ProblemException, problems } from '../common/problem.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import { WorkflowHooks } from './policy-hooks.js';
import { type TaskRow, type TaskStatus, type TaskTransitionRow, taskTransitions, tasks } from '../database/schema.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { actorClass } from './actor-class.js';
import { loadFacts } from './facts-loader.js';
import { decide } from './task-state-machine.js';
import { retryOnConflict } from '../database/tx-retry.js';

export interface TransitionInput {
  taskId: string;
  to: TaskStatus;
  actor: Actor;
  /** Optimistic concurrency: the task version the caller last saw (If-Match). */
  expectedVersion: number;
  reason?: string;
  /** Recorded on the transition for traceability; never used to decide it. */
  evidence?: Array<{ type: string; id: string }>;
  runId?: string;
  approvalId?: string;
}

/** The only writer of `tasks.status` (doc 12 §4): lock, check, decide, record, audit and emit in one transaction. */
@Injectable()
export class WorkflowService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly hooks: WorkflowHooks,
  ) {}

  /** With `outer`, the transition runs in the caller's transaction (as a savepoint): workflow policies use this. */
  async transition(input: TransitionInput, outer?: Tx): Promise<{ task: TaskRow; transitionId: string }> {
    // Inside a caller's transaction a savepoint; on its own, retried when Postgres breaks a deadlock (review I2).
    return outer ? outer.transaction((tx) => this.transitionIn(tx, input)) : retryOnConflict(() => this.db.transaction((tx) => this.transitionIn(tx, input)));
  }

  private async transitionIn(tx: Tx, input: TransitionInput): Promise<{ task: TaskRow; transitionId: string }> {
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).for('update');
    if (!task) throw problems.notFound('Task');
    if (task.version !== input.expectedVersion) {
      throw new ProblemException(412, 'VERSION_CONFLICT', 'Task was changed by someone else', `current version is ${task.version}`, {
        currentVersion: task.version,
      });
    }

    const facts = await loadFacts(tx, task, input.approvalId);
    const decision = decide(facts, input.to, actorClass(input.actor, facts.assignedAuthor), input.reason);
    if (!decision.ok) throw new ProblemException(409, decision.code, 'Transition refused', decision.detail);

    // The approval that authorised this transition is recorded (doc 12 "evidence recorded") and thereby consumed.
    // Caller evidence can never claim an approval: only the one read back from the database is written.
    const approvalUsed = facts.approval && !facts.approval.unusable ? input.approvalId : undefined;
    const evidence = [...(input.evidence ?? []).filter((e) => e.type !== 'approval'), ...(approvalUsed ? [{ type: 'approval', id: approvalUsed }] : [])];
    const version = task.version + 1;
    const transitionId = newId();
    await tx.insert(taskTransitions).values({
      id: transitionId,
      taskId: task.id,
      fromStatus: task.status,
      toStatus: decision.to,
      actor: input.actor,
      reason: input.reason ?? null,
      evidence,
      runId: input.runId ?? null,
      taskVersion: version,
    });

    const entersBlock = decision.to === 'BLOCKED';
    const [updated] = await tx
      .update(tasks)
      .set({
        status: decision.to,
        statusBeforeBlock: entersBlock ? task.status : null,
        blockedReason: entersBlock ? (decision.blockedReason ?? input.reason ?? null) : null,
        reviewCycles: decision.resetCounters?.includes('reviewCycles') ? 0 : task.reviewCycles + (decision.increments?.reviewCycles ?? 0),
        qaCycles: decision.resetCounters?.includes('qaCycles') ? 0 : task.qaCycles + (decision.increments?.qaCycles ?? 0),
        commentRounds: task.commentRounds + (decision.increments?.commentRounds ?? 0),
        updatedAt: sql`now()`,
        version,
      })
      .where(eq(tasks.id, task.id))
      .returning();

    await this.audit.append(tx, {
      actor: input.actor,
      action: 'task.transitioned',
      projectId: task.projectId,
      subject: { type: 'task', id: task.id },
      data: {
        transitionId, transition: decision.transition, from: task.status, to: decision.to, reason: input.reason ?? null,
        approvalId: approvalUsed ?? null, resetCounters: decision.resetCounters ?? [],
      },
    });

    for (const effect of decision.effects) {
      await this.outbox.enqueue(tx, {
        type: `workflow.${effect.type}`,
        destination: `workflow:${effect.type}`,
        payload: { ...effect.payload, taskId: task.id, projectId: task.projectId, transitionId, to: decision.to },
      });
    }
    await this.hooks.taskTransitioned(tx, updated!, task.status);
    return { task: updated!, transitionId };
  }

  async history(taskId: string): Promise<TaskTransitionRow[]> {
    return this.db.select().from(taskTransitions).where(eq(taskTransitions.taskId, taskId)).orderBy(asc(taskTransitions.taskVersion));
  }
}
