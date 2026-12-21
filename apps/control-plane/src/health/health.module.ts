import { Body, Controller, Get, HttpCode, Inject, Injectable, Module, Post, Req, Res } from '@nestjs/common';
import { assertContract, type WorkerHeartbeat } from '@aether/contracts';
import type { Queue } from 'bullmq';
import { gt, sql } from 'drizzle-orm';
import type { Request, Response } from 'express';
import { Auth } from '../auth/auth.types.js';
import { CapabilityTokensService } from '../auth/capability-tokens.service.js';
import { problems } from '../common/problem.js';
import { DB, type Db } from '../database/database.module.js';
import { workerHeartbeats } from '../database/schema.js';
import { AGENT_RUNS_QUEUE } from '../queue/queue.module.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';

const WORKER_STALE_MS = 60_000;

@Injectable()
export class WorkersService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async heartbeat(hb: WorkerHeartbeat): Promise<void> {
    const values = { ...hb, meta: hb.meta ?? null, lastSeenAt: new Date() };
    await this.db.insert(workerHeartbeats).values(values).onConflictDoUpdate({ target: workerHeartbeats.workerId, set: values });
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

@Module({ controllers: [HealthController], providers: [WorkersService] })
export class HealthModule {}
