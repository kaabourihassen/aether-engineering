import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { migrate } from '../../src/database/migrator.js';
import { MIGRATIONS_DIR } from './harness.js';

// IN-121: run_events is partitioned by month on occurred_at (doc 08: "partition by month in M7").
let pg: StartedPostgreSqlContainer;
let owner: Pool;
let app: Pool;
const appPassword = randomUUID();

/** A minimal agent_runs row, for the run_events foreign key. */
async function run(pool: Pool): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO agent_runs (id, root_run_id, agent_key, agent_version, prompt_sha256, output_schema, model_policy, purpose,
       max_attempts, status, input, limits, idempotency_key, created_by)
     VALUES ($1::uuid, $1::uuid, 'echo', '1', 'x', 'Echo', '{}', 'default', 1, 'RUNNING', '{}', '{}', $1::text, '{"type":"system"}')`,
    [id],
  );
  return id;
}
const event = (pool: Pool, runId: string, at: Date, id = randomUUID()) =>
  pool.query(
    `INSERT INTO run_events (run_id, id, step, type, payload, occurred_at) VALUES ($1, $2, 1, 'message', '{}', $3)
     ON CONFLICT DO NOTHING RETURNING id`,
    [runId, id, at],
  );
const partitionOf = async (id: string) =>
  (await owner.query<{ p: string }>('SELECT tableoid::regclass::text AS p FROM run_events WHERE id = $1', [id])).rows[0]?.p;
const monthsAgo = (n: number) => {
  const d = new Date();
  d.setUTCDate(15);
  d.setUTCMonth(d.getUTCMonth() - n);
  return d;
};
const name = (d: Date) => `run_events_y${d.getUTCFullYear()}m${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

beforeAll(async () => {
  pg = await new PostgreSqlContainer('pgvector/pgvector:pg16').withUsername('aether_owner').withPassword('owner-pw').withDatabase('aether').start();
  const conn = { host: pg.getHost(), port: pg.getPort(), database: 'aether', user: 'aether_owner', password: 'owner-pw' };
  owner = new Pool(conn);
  owner.on('error', () => {});
  // Migrate to just before the partitioning, seed events in two past months, then apply the rest.
  const before = mkdtempSync(join(tmpdir(), 'aether-mig-'));
  for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f < '0019')) cpSync(join(MIGRATIONS_DIR, f), join(before, f));
  await migrate(conn, before, { appRolePassword: appPassword });
  const r = await run(owner);
  for (const [i, at] of [monthsAgo(2), monthsAgo(2), monthsAgo(1)].entries()) await event(owner, r, at, `00000000-0000-4000-8000-00000000000${i}`);
  await migrate(conn, MIGRATIONS_DIR, { appRolePassword: appPassword });
  app = new Pool({ ...conn, user: 'aether_app', password: appPassword });
  app.on('error', () => {});
});
afterAll(async () => {
  await app?.end();
  await owner?.end();
  await pg?.stop();
});

describe('run_events partitioning (IN-121)', () => {
  it('existing events survive the migration with their seq', async () => {
    const rows = (await owner.query<{ id: string; seq: string; p: string }>(
      `SELECT id, seq, tableoid::regclass::text AS p FROM run_events WHERE id::text LIKE '00000000-0000-4000-8000-%' ORDER BY seq`)).rows;
    expect(rows.map((r) => r.id.slice(-1))).toEqual(['0', '1', '2']);
    expect(rows.map((r) => Number(r.seq))).toEqual([1, 2, 3]);
    expect(rows.map((r) => r.p)).toEqual([name(monthsAgo(2)), name(monthsAgo(2)), name(monthsAgo(1))]);
    expect((await owner.query("SELECT to_regclass('run_events_unpartitioned') AS t")).rows[0].t).toBeNull();
    // The sequence continues after the copied rows.
    const r = await run(owner);
    const { rows: [n] } = await owner.query<{ seq: string }>(
      `INSERT INTO run_events (run_id, id, step, type, payload, occurred_at) VALUES ($1, $2, 1, 'message', '{}', now()) RETURNING seq`, [r, randomUUID()]);
    expect(Number(n!.seq)).toBeGreaterThan(3);
  });

  it('a new event lands in its month and the same event twice is accepted once', async () => {
    const r = await run(owner);
    const id = randomUUID();
    const at = new Date();
    expect((await event(app, r, at, id)).rowCount).toBe(1);
    expect((await event(app, r, at, id)).rowCount).toBe(0);
    expect(await partitionOf(id)).toBe(name(at));
  });

  it('an event years ahead lands in the default and moves into its partition when that month is created', async () => {
    const r = await run(owner);
    const id = randomUUID();
    const far = new Date();
    far.setUTCFullYear(far.getUTCFullYear() + 2);
    await event(app, r, far, id);
    expect(await partitionOf(id)).toBe('run_events_default');
    expect((await app.query<{ n: number }>('SELECT aether_run_events_ensure_partitions(30) AS n')).rows[0]!.n).toBeGreaterThan(0);
    expect(await partitionOf(id)).toBe(name(far));
    expect((await owner.query('SELECT count(*)::int AS n FROM run_events_default')).rows[0].n).toBe(0);
  });

  it('the app role can maintain partitions but cannot run DDL', async () => {
    await expect(app.query('SELECT aether_run_events_ensure_partitions(3)')).resolves.toBeDefined();
    await expect(app.query('CREATE TABLE x (a int)')).rejects.toThrow(/permission denied/);
    await expect(app.query('DROP TABLE run_events_default')).rejects.toThrow(/must be owner/);
  });

  it('drop_before removes whole months only', async () => {
    const cutoff = monthsAgo(1); // the 15th of last month
    const dropped = (await app.query<{ n: number }>('SELECT aether_run_events_drop_before($1) AS n', [cutoff])).rows[0]!.n;
    expect(dropped).toBe(1); // the month two ago
    const exists = async (d: Date) => (await owner.query('SELECT to_regclass($1) AS t', [name(d)])).rows[0].t !== null;
    expect(await exists(monthsAgo(2))).toBe(false);
    expect(await exists(monthsAgo(1))).toBe(true); // holds the cutoff: kept whole
  });
});
