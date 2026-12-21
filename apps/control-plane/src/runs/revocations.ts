import { Controller, Get, Inject, Query } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { Auth } from '../auth/auth.types.js';
import { parseBody, problems } from '../common/problem.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db } from '../database/database.module.js';
import { TERMINAL_STATUSES } from './run-state.js';

const PAGE = 500;
const RevocationsQuery = z.object({ after: z.string().max(200).optional() }).strict();

/** Position in the (updated_at, id) order of agent_runs. Opaque to the executor. */
interface Cursor { at: string; id: string }
const encode = (c: Cursor) => Buffer.from(JSON.stringify([c.at, c.id])).toString('base64url');
function decode(raw: string): Cursor {
  try {
    const [at, id] = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as [unknown, unknown];
    if (typeof at !== 'string' || Number.isNaN(Date.parse(at)) || typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) throw new Error();
    return { at, id };
  } catch {
    throw problems.validation([{ path: 'after', message: 'is not a revocation cursor' }]);
  }
}

/**
 * IN-48 (doc 07 §4, doc 09 `/revocations`, doc 13: a token is valid only while its run is CLAIMED/RUNNING): runs whose
 * capability tokens the executor must stop honouring: runs that ended, paused runs, runs with a pending cancel or pause
 * the worker has not acknowledged yet, and claimed runs put back in the queue. `at` is when that happened; the executor
 * refuses the run's tokens issued at or before `at` (a resumed run gets a fresh token). Without a cursor the feed
 * starts one token lifetime ago: older tokens have expired anyway.
 */
@Controller('internal/v1')
export class RevocationsController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get('revocations')
  @Auth({ service: ['executor'] })
  async list(@Query() query: unknown) {
    const { after } = parseBody(RevocationsQuery, query);
    const from = after ? decode(after) : null;
    const terminal = sql.join(TERMINAL_STATUSES.map((s) => sql`${s}`), sql`, `);
    const position = from
      ? sql`(updated_at, id) > (${from.at}::timestamptz, ${from.id}::uuid)`
      : sql`updated_at >= now() - make_interval(secs => ${this.config.CAPABILITY_TOKEN_TTL_SECONDS})`;
    const { rows } = await this.db.execute<{ id: string; status: string; updated_at: string }>(sql`
      SELECT id, status, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
      FROM agent_runs
      WHERE (status IN (${terminal}) OR status = 'PAUSED' OR directive IN ('cancel', 'pause')
             OR (status = 'QUEUED' AND claimed_at IS NOT NULL))
        AND ${position}
      ORDER BY updated_at, id LIMIT ${PAGE}`);
    const last = rows.at(-1);
    const cursor = last ? encode({ at: last.updated_at, id: last.id }) : (after ?? encode({ at: new Date(Date.now() - 1000 * this.config.CAPABILITY_TOKEN_TTL_SECONDS).toISOString(), id: '00000000-0000-0000-0000-000000000000' }));
    return { items: rows.map((r) => ({ runId: r.id, status: r.status, at: r.updated_at })), cursor };
  }
}
