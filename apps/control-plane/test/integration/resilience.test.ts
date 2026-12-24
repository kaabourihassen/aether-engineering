/**
 * M7c resilience (doc 14 §4, M7 AC 3): the control plane survives a Redis restart (BullMQ reconnects, a job Redis lost
 * is dispatched again, no run is lost) and a Postgres restart (it serves again, nothing half-written).
 * The app reaches both containers through a ChaosProxy, so a restart (a new host port) is invisible to its config.
 */
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { PG_POOL } from '../../src/database/database.module.js';
import { OutboxRelay } from '../../src/outbox/outbox.relay.js';
import { AGENT_RUNS_QUEUE, QUEUES } from '../../src/queue/queue.module.js';
import type { Actor } from '../../src/audit/audit-hash.js';
import { ProjectsService } from '../../src/projects/projects.service.js';
import { RepositoriesService } from '../../src/repositories/repositories.service.js';
import { RunsService } from '../../src/runs/runs.service.js';
import { TasksService } from '../../src/tasks/tasks.service.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { ChaosProxy } from './chaos-proxy.js';
import { bearer, createOwner, type Infra, login, startApp, startInfra, type TestApp, waitFor } from './harness.js';

let infra: Infra;
let t: TestApp;
let po: Awaited<ReturnType<typeof login>>;
const pgProxy = new ChaosProxy();
const redisProxy = new ChaosProxy();
let seq = 0;
const sys: Actor = { type: 'system', component: 'resilience-test' };

const redisTarget = () => ({ host: infra.redis.getHost(), port: infra.redis.getMappedPort(6379) });
const pgTarget = () => ({ host: infra.pg.getHost(), port: infra.pg.getPort() });
const directRedis = () => new Redis({ ...redisTarget(), password: infra.secrets.redis, maxRetriesPerRequest: null });
/** Postgres as the owner, at its current port (it changes on restart). */
const ownerPool = () => new Pool({ ...pgTarget(), database: 'aether', user: 'aether_owner', password: infra.secrets.dbOwner });

beforeAll(async () => {
  infra = await startInfra();
  const pgPort = await pgProxy.start(pgTarget);
  const redisPort = await redisProxy.start(redisTarget);
  t = await startApp(infra, { DB_HOST: '127.0.0.1', DB_PORT: String(pgPort), REDIS_HOST: '127.0.0.1', REDIS_PORT: String(redisPort), RUN_REDISPATCH_AFTER_MS: '10000' });
  await createOwner(t);
  po = await login(t);
}, 180_000);
afterAll(async () => {
  await t?.close();
  await pgProxy.stop();
  await redisProxy.stop();
  await infra?.stop();
});

async function createRun(): Promise<string> {
  const res = await po.agent.post('/api/v1/runs').set('x-csrf-token', po.csrf).set('Idempotency-Key', `res-${++seq}`).send({ agentKey: 'echo', purpose: 'test', input: {} });
  expect(res.status).toBe(201);
  return res.body.id as string;
}
const claim = (runId: string) =>
  t.http.post(`/internal/v1/runs/${runId}/claim`).set(bearer(t.config.serviceTokens.agentRuntime)).send({ workerId: 'w', runtimeVersion: '0.1.0' });
const jobIdOf = async (pool: Pool, runId: string) =>
  (await pool.query<{ id: string }>(`SELECT id FROM outbox_events WHERE type = 'run.dispatch' AND payload->>'runId' = $1 ORDER BY created_at DESC LIMIT 1`, [runId])).rows[0]?.id;
const healthy = async () => (await t.http.get('/api/v1/health').then((r) => r.status, () => 0)) === 200;

describe('resilience (doc 14 §4)', () => {
  it('redis restart: BullMQ reconnects, the job Redis lost is dispatched again, and every run is claimed once', async () => {
    const queue = t.app.get<Queue>(AGENT_RUNS_QUEUE);
    const relay = t.app.get(OutboxRelay);
    const lost = await createRun();
    await relay.tick();
    const lostJob = (await jobIdOf(infra.ownerPool, lost))!;
    expect(await queue.getJob(lostJob)).toBeTruthy();

    // A restart that loses what Redis held (no RDB/AOF): the worst case the compose AOF (fsync every second) narrows.
    const admin = directRedis();
    await admin.config('SET', 'save', '');
    await admin.config('SET', 'appendonly', 'no');
    await admin.quit();
    redisProxy.block(); // Redis is unreachable
    const duringOutage = await createRun(); // written to the outbox only; delivered once Redis is back
    await infra.redis.restart();
    redisProxy.unblock();

    // The app's client reconnects through the proxy: the queue answers again, without the lost job.
    await waitFor(async () => (await Promise.race([queue.getJob(lostJob).then((j) => j === undefined, () => false), new Promise<false>((ok) => setTimeout(() => ok(false), 2000))])) || undefined, 60_000);
    await waitFor(healthy, 60_000);
    const fresh = await createRun();
    expect(await relay.tick()).toBeGreaterThanOrEqual(1);

    // The sweep finds the run whose job is gone.
    await infra.ownerPool.query(`UPDATE agent_runs SET updated_at = now() - interval '1 hour' WHERE id = $1`, [lost]);
    await infra.ownerPool.query(`UPDATE outbox_events SET dispatched_at = now() - interval '1 hour' WHERE id = $1`, [lostJob]);
    expect(await t.app.get(RunsService).redispatchLost()).toEqual([lost]);
    await relay.tick();

    const seen: string[] = [];
    const connection = directRedis();
    const worker = new Worker(QUEUES.agentRuns, (job) => { seen.push((job.data as { runId: string }).runId); return Promise.resolve(); }, { connection });
    try {
      await waitFor(() => Promise.resolve(seen.includes(lost) && seen.includes(fresh) && seen.includes(duringOutage)), 30_000);
    } finally {
      await worker.close();
      await connection.quit();
    }
    expect(seen.filter((id) => id === lost)).toHaveLength(1);
    expect(seen.filter((id) => id === fresh)).toHaveLength(1);
    expect(seen.filter((id) => id === duringOutage)).toHaveLength(1);
    expect((await claim(lost)).status).toBe(200);
    expect((await claim(fresh)).status).toBe(200);
  }, 180_000);

  it('postgres restart: requests in flight fail whole or succeed, the app serves again, and nothing is half-written', async () => {
    const before = await createRun(); // the session and a run exist before the restart
    // Tasks moving while the database restarts: each move is one transaction (task row + transition + audit + outbox).
    const human: Actor = { type: 'human', userId: po.user.id };
    const projectId = (await t.app.get(ProjectsService).create({ key: `RS${++seq}`, name: 'Resilience' }, human)).id;
    const repoId = (await t.app.get(RepositoriesService).connect(projectId, { fullName: `acme/rs${seq}`, defaultBranch: 'main', enabled: true }, human)).id;
    const workflow = t.app.get(WorkflowService);
    const taskIds: string[] = [];
    for (let i = 0; i < 10; i++) {
      taskIds.push((await t.app.get(TasksService).create(projectId, { kind: 'task', title: `t${i}`, requiredRole: 'backend', repositoryId: repoId, priority: 'P2', criteria: [{ ref: 'AC1', text: 'x' }] }, human)).id);
    }
    const moves = taskIds.map((id, i) =>
      new Promise<void>((ok) => setTimeout(ok, 100 + i * 60)).then(() =>
        workflow.transition({ taskId: id, to: 'PLANNING', actor: sys, expectedVersion: 0 }).then(() => 'ok' as const, () => 'failed' as const)));
    const inFlight = Array.from({ length: 20 }, (_, i) =>
      new Promise<void>((ok) => setTimeout(ok, i * 50)).then(() =>
        po.agent.post('/api/v1/runs').set('x-csrf-token', po.csrf).set('Idempotency-Key', `pg-${++seq}`).send({ agentKey: 'echo', purpose: 'test', input: {} })
          .then((r) => r.status, () => 599)));
    await new Promise((ok) => setTimeout(ok, 200));
    await infra.pg.restart();
    pgProxy.cut();
    const statuses = await Promise.all(inFlight);
    for (const s of statuses) expect(s === 201 || s >= 500).toBe(true);
    // The restart really landed among the requests: some succeeded before it, some failed during it.
    expect(statuses.filter((s) => s === 201).length).toBeGreaterThan(0);
    expect(statuses.filter((s) => s >= 500).length).toBeGreaterThan(0);
    const moved = await Promise.all(moves);
    expect(moved).toContain('ok');
    expect(moved).toContain('failed');
    await waitFor(healthy, 60_000);

    const pool = ownerPool();
    try {
      // Every run has its dispatch (one transaction), every task its last transition (tx atomicity).
      const orphans = await pool.query(`SELECT r.id FROM agent_runs r WHERE NOT EXISTS (
        SELECT 1 FROM outbox_events o WHERE o.type = 'run.dispatch' AND o.payload->>'runId' = r.id::text)`);
      expect(orphans.rows).toEqual([]);
      const drift = await pool.query(`SELECT t.id FROM tasks t WHERE EXISTS (SELECT 1 FROM task_transitions x WHERE x.task_id = t.id)
        AND t.status <> (SELECT x.to_status FROM task_transitions x WHERE x.task_id = t.id ORDER BY x.occurred_at DESC LIMIT 1)`);
      expect(drift.rows).toEqual([]);
      expect((await pool.query('SELECT 1 FROM agent_runs WHERE id = $1', [before])).rowCount).toBe(1);
      // A move either happened whole (status, transition and audit) or not at all.
      const { rows } = await pool.query<{ status: string; transitions: string; audits: string }>(`SELECT t.status,
          (SELECT count(*) FROM task_transitions x WHERE x.task_id = t.id) AS transitions,
          (SELECT count(*) FROM audit.events e WHERE e.subject_id = t.id::text AND e.action = 'task.transitioned') AS audits
        FROM tasks t WHERE t.id = ANY($1)`, [taskIds]);
      expect(rows).toHaveLength(10);
      for (const r of rows) expect([r.status, r.transitions, r.audits]).toEqual(r.status === 'PLANNING' ? ['PLANNING', '1', '1'] : ['CREATED', '0', '0']);
    } finally {
      await pool.end();
    }
    const after = await createRun();
    await t.app.get(OutboxRelay).tick();
    expect((await claim(after)).status).toBe(200);
    // No connection is left checked out: a transaction whose BEGIN failed during the restart released its client
    // (patches/drizzle-orm; before the patch it leaked, and pool.end() at shutdown never returned).
    const appPool = t.app.get<Pool>(PG_POOL);
    await waitFor(() => Promise.resolve(appPool.totalCount === appPool.idleCount || undefined), 10_000);
  }, 180_000);
});
