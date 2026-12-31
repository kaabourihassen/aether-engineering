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
  private sweeping = false;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly runs: RunsService,
    private readonly audit: AuditService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.config.BACKGROUND_JOBS) return;
    try {
      const n = await this.graceAfterStart();
      if (n) this.logger.log(`gave ${n} active run(s) a lease grace period after start`);
    } catch (err) {
      this.logger.warn(`lease grace after start failed: ${(err as Error).message}`);
    }
    this.timer = setInterval(() => {
      if (this.sweeping) return; // a pass still running (Redis or Postgres slow): never overlap
      this.sweeping = true;
      this.reap()
        .then(() => this.runs.redispatchLost()) // M7c: runs whose job Redis lost
        .catch((err: Error) => this.logger.error(`reaper failed: ${err.message}`))
        .finally(() => (this.sweeping = false));
    }, this.config.REAPER_INTERVAL_MS);
  }

  /**
   * IN-165: while the control plane was down (a restart, a rebuild) no worker could heartbeat, so a lease running out
   * then says nothing about the worker. At start every active run gets one more lease period: a live worker's next
   * heartbeat renews it, and a dead worker's run is reaped one lease later instead of being retried at once.
   */
  async graceAfterStart(): Promise<number> {
    const until = sql`greatest(${agentRuns.leaseExpiresAt}, now() + make_interval(secs => ${this.config.RUN_LEASE_SECONDS}))`;
    const rows = await this.db
      .update(agentRuns)
      .set({ leaseExpiresAt: until })
      .where(inArray(agentRuns.status, ['CLAIMED', 'RUNNING']))
      .returning({ id: agentRuns.id });
    return rows.length;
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
        // IN-162: the PO asked this run to stop; a worker that never reported is not a reason to run it again.
        if (run.directive === 'cancel') {
          const cancelled = await this.runs.setStatus(tx, run, 'CANCELLED', { finishedAt: new Date() });
          await this.audit.append(tx, { actor, action: 'run.cancelled', subject: { type: 'agent_run', id: run.id }, data: { reason: 'lease expired after a cancel request', attempt: run.attempt } });
          await this.runs.notifyCompleted(tx, cancelled);
          result.lost.push(run.id);
          continue;
        }
        const lost = await this.runs.setStatus(tx, run, 'LOST', { finishedAt: new Date(), error: { class: 'TRANSIENT_INFRA', code: 'LEASE_EXPIRED', message: `Worker ${run.workerId} stopped heartbeating` } });
        await this.audit.append(tx, { actor, action: 'run.lost', subject: { type: 'agent_run', id: run.id }, data: { workerId: run.workerId, attempt: run.attempt } });
        result.lost.push(run.id);

        if (run.attempt < run.maxAttempts) {
          const attempt = run.attempt + 1;
          const id = await this.runs.newAttempt(tx, run, actor, `${run.rootRunId}:attempt:${attempt}`);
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
