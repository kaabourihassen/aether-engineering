import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { context, propagation, SpanKind, trace } from '@opentelemetry/api';
import { assertContract } from '@aether/contracts';
import type { Queue } from 'bullmq';
import { sql } from 'drizzle-orm';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db } from '../database/database.module.js';
import { WorkflowHooks } from '../workflow/policy-hooks.js';
import { AGENT_RUNS_QUEUE, MEMORY_INDEX_QUEUE } from '../queue/queue.module.js';

interface PendingRow extends Record<string, unknown> {
  id: string;
  type: string;
  destination: string;
  payload: Record<string, unknown>;
  attempts: number;
}

const BATCH = 50;
const tracer = trace.getTracer('aether-control-plane');

/**
 * Dispatches committed outbox rows to their destination. Rows are claimed with FOR UPDATE SKIP LOCKED so several
 * relays could run safely; BullMQ jobId = outbox id makes re-dispatch after a crash idempotent.
 */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OutboxRelay.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AGENT_RUNS_QUEUE) private readonly agentRuns: Queue,
    @Inject(MEMORY_INDEX_QUEUE) private readonly memoryIndex: Queue,
    private readonly hooks: WorkflowHooks,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.BACKGROUND_JOBS) return;
    this.timer = setInterval(() => void this.tick(), this.config.OUTBOX_POLL_INTERVAL_MS);
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Dispatches one batch; returns the number of rows dispatched. Public for tests. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      return await this.db.transaction(async (tx) => {
        const { rows } = await tx.execute<PendingRow>(sql`
          SELECT id, type, destination, payload, attempts FROM outbox_events
          WHERE dispatched_at IS NULL AND available_at <= now()
          ORDER BY available_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED`);
        let dispatched = 0;
        for (const row of rows) {
          try {
            await this.dispatch(row);
            await tx.execute(sql`UPDATE outbox_events SET dispatched_at = now(), attempts = attempts + 1 WHERE id = ${row.id}`);
            dispatched++;
          } catch (err) {
            const delaySec = Math.min(2 ** row.attempts, 300);
            this.logger.warn(`outbox ${row.id} dispatch failed (attempt ${row.attempts + 1}): ${(err as Error).message}`);
            await tx.execute(sql`UPDATE outbox_events SET attempts = attempts + 1, last_error = ${(err as Error).message},
              available_at = now() + make_interval(secs => ${delaySec}) WHERE id = ${row.id}`);
          }
        }
        return dispatched;
      });
    } catch (err) {
      this.logger.error(`outbox tick failed: ${(err as Error).message}`);
      return 0;
    } finally {
      this.running = false;
    }
  }

  private async dispatch(row: PendingRow): Promise<void> {
    const tp = row.payload.traceparent;
    const parent = propagation.extract(context.active(), typeof tp === 'string' ? { traceparent: tp } : {});
    await tracer.startActiveSpan(`outbox.dispatch ${row.destination}`, { kind: SpanKind.PRODUCER }, parent, async (span) => {
      try {
        if (row.destination.startsWith('workflow:')) {
          // Effects with a consumer (M2d: scheduler.notify) run here; the others are accepted and recorded as dispatched
          // rather than retried forever until their milestone adds a consumer.
          if (!(await this.hooks.effect(row.destination.slice('workflow:'.length), row.payload))) {
            this.logger.log(`outbox ${row.id}: ${row.destination} has no consumer yet; marked dispatched`);
          }
          return;
        }
        const carrier: Record<string, string> = {};
        propagation.inject(context.active(), carrier);
        if (row.destination === 'queue:memory-index') {
          const job = assertContract('MemoryIndexJob', { ...row.payload, ...(carrier.traceparent ? { traceparent: carrier.traceparent } : {}) });
          // doc 03 §4: memory-index retries 5 times, exponential.
          await this.memoryIndex.add('index', job, {
            jobId: row.id,
            attempts: 5,
            backoff: { type: 'exponential', delay: 10_000 },
            removeOnComplete: { count: 1000 },
            removeOnFail: { count: 5000 },
          });
          return;
        }
        if (row.destination !== 'queue:agent-runs') throw new Error(`Unknown outbox destination ${row.destination}`);
        const job = assertContract('AgentRunJob', { ...row.payload, ...(carrier.traceparent ? { traceparent: carrier.traceparent } : {}) });
        await this.agentRuns.add('run', job, {
          jobId: row.id,
          attempts: 3,
          backoff: { type: 'exponential', delay: 30_000 },
          removeOnComplete: { count: 1000 },
          removeOnFail: { count: 5000 },
        });
      } finally {
        span.end();
      }
    });
  }
}
