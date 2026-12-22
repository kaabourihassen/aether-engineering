import { Body, Controller, Get, HttpCode, Inject, Injectable, Module, Post, Req, Res } from '@nestjs/common';
import { assertContract, type WorkerHeartbeat } from '@aether/contracts';
import type { Queue } from 'bullmq';
import { and, eq, gt, sql } from 'drizzle-orm';
import type { Request, Response } from 'express';
import { AuditService } from '../audit/audit.service.js';
import { Auth } from '../auth/auth.types.js';
import { CapabilityTokensService } from '../auth/capability-tokens.service.js';
import { problems } from '../common/problem.js';
import { DB, type Db } from '../database/database.module.js';
import { workerHeartbeats } from '../database/schema.js';
import { AGENT_RUNS_QUEUE } from '../queue/queue.module.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';

const WORKER_STALE_MS = 60_000;

/** doc 11 §9: the executor's default disk watermark, when its heartbeat does not name its own. */
const DEFAULT_DISK_WATERMARK_PCT = 85;

const diskPct = (meta: Record<string, unknown> | null | undefined, key: string): number | null =>
  typeof meta?.[key] === 'number' ? meta[key] : null;

@Injectable()
export class WorkersService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  /**
   * Records the heartbeat. An executor whose data volume crosses its disk watermark (doc 11 §9: provisioning stops)
   * is audited once as `executor.disk_watermark`, and once as `executor.disk_recovered` when it goes back below: the
   * PO's alert until notifications exist.
   */
  async heartbeat(hb: WorkerHeartbeat): Promise<void> {
    const values = { ...hb, meta: hb.meta ?? null, lastSeenAt: new Date() };
    await this.db.transaction(async (tx) => {
      const [prev] = await tx
        .select({ meta: workerHeartbeats.meta })
        .from(workerHeartbeats)
        .where(eq(workerHeartbeats.workerId, hb.workerId))
        .for('update');
      await tx.insert(workerHeartbeats).values(values).onConflictDoUpdate({ target: workerHeartbeats.workerId, set: values });
      if (hb.kind !== 'executor') return;
      const now = diskPct(hb.meta, 'diskUsedPct');
      if (now === null) return;
      const mark = diskPct(hb.meta, 'diskWatermarkPct') ?? DEFAULT_DISK_WATERMARK_PCT;
      const before = diskPct(prev?.meta, 'diskUsedPct');
      const wasAbove = before !== null && before >= (diskPct(prev?.meta, 'diskWatermarkPct') ?? DEFAULT_DISK_WATERMARK_PCT);
      const isAbove = now >= mark;
      if (isAbove === wasAbove) return;
      await this.audit.append(tx, {
        actor: { type: 'service', service: 'executor' },
        action: isAbove ? 'executor.disk_watermark' : 'executor.disk_recovered',
        subject: { type: 'executor', id: hb.workerId },
        data: { workerId: hb.workerId, diskUsedPct: now, watermarkPct: mark },
      });
    });
  }

  /**
   * IN-58: 'up' only when some executor heartbeat is younger than WORKER_STALE_MS and reports `meta.docker === 'up'`.
   * Sandbox runs are not dispatched otherwise.
   */
  async executorState(): Promise<'up' | 'down'> {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(workerHeartbeats)
      .where(and(
        eq(workerHeartbeats.kind, 'executor'),
        gt(workerHeartbeats.lastSeenAt, new Date(Date.now() - WORKER_STALE_MS)),
        sql`${workerHeartbeats.meta}->>'docker' = 'up'`,
      ));
    return (row?.n ?? 0) > 0 ? 'up' : 'down';
  }

  async live(): Promise<{ agent_runtime: number; executor: number }> {
    const rows = await this.db
      .select({ kind: workerHeartbeats.kind, n: sql<number>`count(*)::int` })
      .from(workerHeartbeats)
      .where(gt(workerHeartbeats.lastSeenAt, new Date(Date.now() - WORKER_STALE_MS)))
      .groupBy(workerHeartbeats.kind);
    const out = { agent_runtime: 0, executor: 0 };
    for (const r of rows) out[r.kind] = r.n;
    return out;
  }
}

@Controller()
export class HealthController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(AGENT_RUNS_QUEUE) private readonly queue: Queue,
    private readonly workers: WorkersService,
    private readonly tokens: CapabilityTokensService,
  ) {}

  /** Aggregate health. Unauthenticated (used by Compose healthchecks); reveals only up/down status. */
  @Get('api/v1/health')
  @Auth('public')
  @ApiContract({ summary: 'Health', response: R.HealthResponse })
  async health(@Res({ passthrough: true }) res: Response) {
    const check = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
        return 'up' as const;
      } catch {
        return 'down' as const;
      }
    };
    const [database, redis] = await Promise.all([
      check(() => this.db.execute(sql`SELECT 1`)),
      check(() => this.queue.getJobCounts('waiting')),
    ]);
    const workers = database === 'up' ? await this.workers.live() : { agent_runtime: 0, executor: 0 };
    const core = database === 'up' && redis === 'up';
    const status = !core ? 'down' : workers.agent_runtime > 0 && workers.executor > 0 ? 'ok' : 'degraded';
    res.status(core ? 200 : 503);
    return { status, checks: { database, redis, workers } };
  }

  @Get('internal/v1/.well-known/jwks.json')
  @Auth('public')
  jwks() {
    return this.tokens.jwks();
  }

  @Post('internal/v1/workers/heartbeat')
  @Auth({ service: ['agent_runtime', 'executor'] })
  @HttpCode(204)
  async workerHeartbeat(@Req() req: Request, @Body() body: unknown) {
    const hb = assertContract('WorkerHeartbeat', body);
    // A service may only register workers of its own kind.
    if (req.auth?.kind !== 'service' || req.auth.service !== hb.kind) throw problems.forbidden('Worker kind does not match service identity');
    await this.workers.heartbeat(hb);
  }
}

@Module({ controllers: [HealthController], providers: [WorkersService], exports: [WorkersService] })
export class HealthModule {}
