import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, gt } from 'drizzle-orm';
import { problems } from '../common/problem.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db } from '../database/database.module.js';
import { agentRuns, runEvents } from '../database/schema.js';
import { TERMINAL_STATUSES } from '../runs/run-state.js';

export interface StreamSink {
  /** One SSE frame; resolves false once the client is gone (after waiting for the buffer to drain if full). */
  write(frame: string): Promise<boolean>;
  end(): void;
}

const BATCH = 500;
const KEEPALIVE_MS = 15_000;

const frame = (event: string, data: unknown, id?: number) => `${id !== undefined ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/**
 * Run live stream (IN-40): polls Postgres for the run's new events (cursor: run_events.seq) and its status
 * (version), and pushes them as SSE frames until the run is terminal and every event is delivered.
 * The DB connection is used only during each poll, never held between polls.
 */
@Injectable()
export class RunStreamService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async assertRun(runId: string): Promise<void> {
    const [run] = await this.db.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.id, runId));
    if (!run) throw problems.notFound('Run');
  }

  /** Streams until the run ends or `signal` aborts (client gone). */
  async pump(runId: string, afterSeq: number, sink: StreamSink, signal: AbortSignal): Promise<void> {
    let cursor = afterSeq;
    let version = -1;
    let lastWrite = Date.now();
    const send = (f: string) => {
      lastWrite = Date.now();
      return sink.write(f);
    };
    try {
      while (!signal.aborted) {
        // Status first: if it is terminal, every event of the run is already committed (events precede completion).
        const [run] = await this.db.select().from(agentRuns).where(eq(agentRuns.id, runId));
        if (!run) return;
        const events = await this.db
          .select({ seq: runEvents.seq, step: runEvents.step, type: runEvents.type, payload: runEvents.payload, occurredAt: runEvents.occurredAt })
          .from(runEvents)
          .where(and(eq(runEvents.runId, runId), gt(runEvents.seq, cursor)))
          .orderBy(asc(runEvents.seq))
          .limit(BATCH);
        const terminal = TERMINAL_STATUSES.includes(run.status);
        const sendStatus = async () => {
          if (run.version === version) return true;
          version = run.version;
          return send(frame('run.status', {
            status: run.status, directive: run.directive, inputTokens: run.inputTokens, outputTokens: run.outputTokens,
            costUsd: Number(run.costUsd), durationMs: run.durationMs, llmCalls: run.llmCalls,
          }));
        };
        // A live run's status leads (the view shows it first); a finished run's status follows its last events.
        if (!terminal && !(await sendStatus())) return;
        for (const e of events) {
          if (!(await send(frame('run.event', e, e.seq))) || signal.aborted) return;
          cursor = e.seq;
        }
        if (events.length === BATCH) continue; // more to drain before waiting
        if (terminal) {
          if (await sendStatus()) await send(frame('run.end', { status: run.status }));
          return;
        }
        if (Date.now() - lastWrite >= KEEPALIVE_MS && !(await send(': keepalive\n\n'))) return;
        await sleep(this.config.STREAM_POLL_MS, signal);
      }
    } finally {
      sink.end();
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}
