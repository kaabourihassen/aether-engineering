import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { and, inArray, lt, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service.js';
import { newId } from '../common/ids.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db } from '../database/database.module.js';
import { agentRuns, deadLetters } from '../database/schema.js';
import { RunsService } from './runs.service.js';

const BATCH = 50;

export interface ReapResult {
  lost: string[];
  retried: string[];
  escalated: string[];
}

/**
 * Lease reaper (blueprint 03 §5). Runs whose lease expired are marked LOST. If attempts remain, a new attempt row
 * is created (resuming from checkpoint) and dispatched; otherwise the run is dead-lettered and escalated.
 */
@Injectable()
export class ReaperService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(ReaperService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly runs: RunsService,
    private readonly audit: AuditService,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.BACKGROUND_JOBS) return;
    this.timer = setInterval(() => {
      this.reap().catch((err: Error) => this.logger.error(`reaper failed: ${err.message}`));
    }, this.config.REAPER_INTERVAL_MS);
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async reap(): Promise<ReapResult> {
    return this.db.transaction(async (tx) => {
      const result: ReapResult = { lost: [], retried: [], escalated: [] };
      const expired = await tx
        .select()
        .from(agentRuns)
        .where(and(inArray(agentRuns.status, ['CLAIMED', 'RUNNING']), lt(agentRuns.leaseExpiresAt, sql`now()`)))
        .limit(BATCH)
        .for('update', { skipLocked: true });

      for (const run of expired) {
        const actor = { type: 'system', component: 'reaper' } as const;
        const lost = await this.runs.setStatus(tx, run, 'LOST', { finishedAt: new Date(), error: { class: 'TRANSIENT_INFRA', code: 'LEASE_EXPIRED', message: `Worker ${run.workerId} stopped heartbeating` } });
        await this.audit.append(tx, { actor, action: 'run.lost', subject: { type: 'agent_run', id: run.id }, data: { workerId: run.workerId, attempt: run.attempt } });
        result.lost.push(run.id);

        if (run.attempt < run.maxAttempts) {
          const id = newId();
          const attempt = run.attempt + 1;
          await tx.insert(agentRuns).values({
            id,
            rootRunId: run.rootRunId,
            parentRunId: run.id,
            projectId: run.projectId,
            taskId: run.taskId,
            agentKey: run.agentKey,
            agentVersion: run.agentVersion,
            promptSha256: run.promptSha256,
            outputSchema: run.outputSchema,
            modelPolicy: run.modelPolicy,
            purpose: run.purpose,
            attempt,
            maxAttempts: run.maxAttempts,
            resumeFromCheckpoint: true,
            status: 'QUEUED',
            traceparent: run.traceparent, // retries stay attached to the original request's trace
            input: run.input,
            limits: run.limits,
            allowedTools: run.allowedTools,
            idempotencyKey: `${run.rootRunId}:attempt:${attempt}`,
            createdBy: actor,
          });
          await this.runs.enqueueRun(tx, id, `${run.rootRunId}:attempt:${attempt}`);
          await this.audit.append(tx, { actor, action: 'run.retried', subject: { type: 'agent_run', id }, data: { previousRunId: run.id, attempt } });
          result.retried.push(id);
        } else {
          await tx.insert(deadLetters).values({ id: newId(), queue: 'agent-runs', jobId: run.id, payload: { runId: run.id, rootRunId: run.rootRunId }, error: 'Lease expired and attempts exhausted', attempts: run.attempt });
          await this.audit.append(tx, { actor, action: 'run.escalated', subject: { type: 'agent_run', id: run.id }, data: { reason: 'ATTEMPTS_EXHAUSTED', attempts: run.attempt } });
          await this.runs.notifyCompleted(tx, lost); // no attempt follows: the workflow decides what happens next (review C1)
          result.escalated.push(run.id);
        }
      }
      if (result.lost.length) this.logger.warn(`reaped ${result.lost.length} run(s): ${result.retried.length} retried, ${result.escalated.length} escalated`);
      return result;
    });
  }
}
