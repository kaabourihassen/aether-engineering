import { Inject, Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service.js';
import { scrub } from '../common/redaction.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db } from '../database/database.module.js';
import { ExecutorClient, ExecutorUnavailable } from '../workspaces/executor.client.js';

const DAY_MS = 86_400_000;
const STARTUP_DELAY_MS = 60_000;
const MONTHS_AHEAD = 3;

export interface RetentionResult {
  partitionsCreated: number;
  partitionsDropped: number;
  runEventsDeleted: number;
  artifactsPurged: number;
  artifactFilesDeleted: number;
  artifactFilesKept: number;
}

/**
 * U-16 retention (doc 13 §7, IN-121), with the run_events partition upkeep. Run events (tool payloads are their
 * `tool_call_*` rows) older than RETENTION_RUN_EVENTS_DAYS are dropped by whole monthly partition, then by row; an
 * artifact older than RETENTION_ARTIFACTS_DAYS (or past its own retention_until) keeps its row and loses its content.
 * The audit log is kept indefinitely. Runs a minute after start, then every RETENTION_INTERVAL_MS; each run is audited.
 */
@Injectable()
export class RetentionJob implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RetentionJob.name);
  private timer?: NodeJS.Timeout;
  private first?: NodeJS.Timeout;
  private running = false;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly executor: ExecutorClient,
  ) {}

  onModuleInit(): void {
    if (!this.config.BACKGROUND_JOBS) return;
    this.first = setTimeout(() => void this.tick(), STARTUP_DELAY_MS);
    this.first.unref();
    this.timer = setInterval(() => void this.tick(), this.config.RETENTION_INTERVAL_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
  }

  /** One pass; undefined when one is already running or it failed (logged as retention.failed). */
  async tick(now: Date = new Date()): Promise<RetentionResult | undefined> {
    if (this.running) return undefined;
    this.running = true;
    const done: Partial<RetentionResult> = {};
    try {
      const eventsCutoff = new Date(now.getTime() - this.config.RETENTION_RUN_EVENTS_DAYS * DAY_MS);
      const artifactsCutoff = new Date(now.getTime() - this.config.RETENTION_ARTIFACTS_DAYS * DAY_MS);
      done.partitionsCreated = await this.scalar(sql`SELECT aether_run_events_ensure_partitions(${MONTHS_AHEAD}) AS n`);
      done.partitionsDropped = await this.scalar(sql`SELECT aether_run_events_drop_before(${eventsCutoff}) AS n`);
      done.runEventsDeleted = (await this.db.execute(sql`DELETE FROM run_events WHERE occurred_at < ${eventsCutoff}`)).rowCount ?? 0;
      const purged = await this.db.execute(sql`
        UPDATE artifacts SET purged_at = ${now}
         WHERE purged_at IS NULL AND coalesce(retention_until, created_at + make_interval(days => ${this.config.RETENTION_ARTIFACTS_DAYS})) < ${now}`);
      done.artifactsPurged = purged.rowCount ?? 0;
      const files = await this.deleteFiles(now);
      const result: RetentionResult = {
        partitionsCreated: done.partitionsCreated,
        partitionsDropped: done.partitionsDropped,
        runEventsDeleted: done.runEventsDeleted,
        artifactsPurged: done.artifactsPurged,
        artifactFilesDeleted: files.deleted,
        artifactFilesKept: files.kept,
      };
      await this.audit.record({
        actor: { type: 'system', component: 'retention' },
        action: 'retention.applied',
        data: {
          ...result,
          runEventsDays: this.config.RETENTION_RUN_EVENTS_DAYS,
          artifactsDays: this.config.RETENTION_ARTIFACTS_DAYS,
          eventsCutoff: eventsCutoff.toISOString(),
          artifactsCutoff: artifactsCutoff.toISOString(),
        },
      });
      return result;
    } catch (err) {
      // The database's own message (drizzle wraps it in "Failed query: ..." with the cause attached).
      const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
      const error = scrub(cause instanceof Error ? cause.message : String(cause));
      this.logger.error(`retention.failed: ${error}`);
      // Whatever was already deleted is audited too (M7b final review).
      await this.audit
        .record({ actor: { type: 'system', component: 'retention' }, action: 'retention.failed', data: { ...done, error } })
        .catch((e: unknown) => this.logger.error(`retention.failed could not be audited: ${scrub(String(e))}`));
      return undefined;
    } finally {
      this.running = false;
    }
  }

  /**
   * Content whose every row is purged: ask the executor to delete it. It keeps bytes stored again within a day
   * (409) and may be down; either way the bytes are retried on the next pass.
   */
  private async deleteFiles(now: Date): Promise<{ deleted: number; kept: number }> {
    const pending = await this.db.execute<{ sha256: string }>(sql`
      SELECT DISTINCT a.sha256 FROM artifacts a
       WHERE a.purged_at IS NOT NULL AND a.content_deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM artifacts b WHERE b.sha256 = a.sha256 AND b.purged_at IS NULL)`);
    let deleted = 0;
    let kept = 0;
    for (const { sha256 } of pending.rows) {
      let outcome: Awaited<ReturnType<ExecutorClient['deleteArtifact']>>;
      try {
        outcome = await this.executor.deleteArtifact(sha256);
      } catch (err) {
        // Unavailable or refusing (e.g. a rotated service token): the bytes stay for the next pass; the pass goes on.
        if (!(err instanceof ExecutorUnavailable)) this.logger.warn(`retention: the executor refused to delete ${sha256}: ${scrub(String(err))}`);
        outcome = 'recent';
      }
      if (outcome === 'recent') {
        kept++;
        continue;
      }
      await this.db.execute(sql`UPDATE artifacts SET content_deleted_at = ${now} WHERE sha256 = ${sha256} AND content_deleted_at IS NULL`);
      deleted++;
    }
    if (kept) this.logger.warn(`retention: ${kept} expired artifact file(s) kept by the executor for now; retried next pass`);
    return { deleted, kept };
  }

  private async scalar(query: ReturnType<typeof sql>): Promise<number> {
    const res = await this.db.execute<{ n: number }>(query);
    return Number(res.rows[0]?.n ?? 0);
  }
}
