import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { AuditService } from '../audit/audit.service.js';
import { problems } from '../common/problem.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import { agentRuns, deadLetters } from '../database/schema.js';
import { RunsService } from '../runs/runs.service.js';

export type DeadLetterStatus = 'open' | 'resolved' | 'all';
const LIMIT = 200;

/**
 * Doc 09 DLQ management (M6c). A dead letter is a job that exhausted its retries (today: agent runs, from the reaper
 * and from repeated infrastructure failures). The PO retries it or resolves it with a note; both are audited.
 */
@Injectable()
export class DeadLettersService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly runs: RunsService,
  ) {}

  async list(status: DeadLetterStatus) {
    const where: SQL | undefined = status === 'open' ? isNull(deadLetters.resolvedAt) : status === 'resolved' ? isNotNull(deadLetters.resolvedAt) : undefined;
    const rows = await this.db
      .select({
        letter: deadLetters,
        run: { id: agentRuns.id, agentKey: agentRuns.agentKey, projectId: agentRuns.projectId, taskId: agentRuns.taskId, status: agentRuns.status },
      })
      .from(deadLetters)
      .leftJoin(agentRuns, and(eq(deadLetters.queue, 'agent-runs'), sql`${agentRuns.id}::text = ${deadLetters.jobId}`))
      .where(where)
      .orderBy(desc(deadLetters.createdAt), desc(deadLetters.id))
      .limit(LIMIT);
    return rows.map(({ letter, run }) => ({ ...toDto(letter), run: run?.id ? run : null }));
  }

  /** A new attempt of the dead run. Refused for a task's run: the workflow already reacted to its failure (IN-118). */
  async retry(id: string, actor: Actor) {
    return this.db.transaction(async (tx) => {
      const letter = await this.lockOpen(tx, id);
      if (letter.queue !== 'agent-runs') throw problems.conflict('DLQ_RETRY_UNSAFE', `Jobs of queue ${letter.queue} cannot be retried from here`);
      const run = await this.runs.lock(tx, letter.jobId);
      if (run.taskId) {
        throw problems.conflict('DLQ_RETRY_UNSAFE', "The run belongs to a task whose workflow already handled the failure: act on the task, then resolve this letter");
      }
      const newRunId = await this.runs.newAttempt(tx, run, actor, `${run.rootRunId}:dlq:${letter.id}`);
      const [updated] = await tx.update(deadLetters).set({ resolvedAt: new Date(), resolution: `retried:${newRunId}` }).where(eq(deadLetters.id, id)).returning();
      await this.audit.append(tx, { actor, action: 'dead_letter.retried', projectId: run.projectId ?? undefined, subject: { type: 'dead_letter', id }, data: { runId: run.id, newRunId } });
      return toDto(updated!);
    });
  }

  async resolve(id: string, note: string, actor: Actor) {
    return this.db.transaction(async (tx) => {
      await this.lockOpen(tx, id);
      const [updated] = await tx.update(deadLetters).set({ resolvedAt: new Date(), resolution: `resolved: ${note}` }).where(eq(deadLetters.id, id)).returning();
      await this.audit.append(tx, { actor, action: 'dead_letter.resolved', subject: { type: 'dead_letter', id }, data: { note } });
      return toDto(updated!);
    });
  }

  private async lockOpen(tx: Tx, id: string) {
    const [letter] = await tx.select().from(deadLetters).where(eq(deadLetters.id, id)).for('update');
    if (!letter) throw problems.notFound('Dead letter');
    if (letter.resolvedAt) throw problems.conflict('DLQ_ALREADY_RESOLVED', `The dead letter was already handled (${letter.resolution ?? 'resolved'})`);
    return letter;
  }
}

/** Never the job payload: it is the queue's internal message. */
function toDto(l: typeof deadLetters.$inferSelect) {
  return { id: l.id, queue: l.queue, jobId: l.jobId, error: l.error, attempts: l.attempts, createdAt: l.createdAt, resolvedAt: l.resolvedAt, resolution: l.resolution };
}
