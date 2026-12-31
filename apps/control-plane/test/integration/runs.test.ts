import type { Queue } from 'bullmq';
import { OutboxRelay } from '../../src/outbox/outbox.relay.js';
import { AGENT_RUNS_QUEUE } from '../../src/queue/queue.module.js';
import { ReaperService } from '../../src/runs/reaper.service.js';
import { RunsService } from '../../src/runs/runs.service.js';
import { AuditService } from '../../src/audit/audit.service.js';
import { bearer, createOwner, type Infra, login, startApp, startInfra, type TestApp, usage } from './harness.js';

let infra: Infra;
let t: TestApp;
let po: Awaited<ReturnType<typeof login>>;
let seq = 0;

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra, { RUN_MAX_ATTEMPTS: '2', RUN_MAX_INFRA_FAILURES: '2' });
  await createOwner(t);
  po = await login(t);
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

async function createRun(input: Record<string, unknown> = { durationSeconds: 1 }) {
  const res = await po.agent.post('/api/v1/runs').set('x-csrf-token', po.csrf).set('Idempotency-Key', `k-${++seq}`).send({ agentKey: 'echo', purpose: 'test', input });
  expect(res.status).toBe(201);
  return res.body as { id: string; status: string };
}

async function claim(runId: string, workerId = 'worker-1') {
  return t.http.post(`/internal/v1/runs/${runId}/claim`).set(bearer(t.config.serviceTokens.agentRuntime)).send({ workerId, runtimeVersion: '0.1.0' });
}

const event = (n: number, type = 'message') => ({
  eventId: `0193f2c1-7b2a-7cc0-8f00-${String(n).padStart(12, '0')}`,
  at: new Date().toISOString(),
  step: n,
  type,
  ...(type === 'message' ? { role: 'assistant', text: `step ${n}` } : { node: 'act', phase: 'enter' }),
});

describe('walking skeleton protocol (control plane side)', () => {
  it('create → outbox → BullMQ → claim → heartbeats → events → complete, fully audited', async () => {
    const run = await createRun();
    expect(run.status).toBe('QUEUED');

    // Outbox → queue (relay is triggered manually in tests).
    // ≥ 1: boot also queues memory-index jobs for the organization policy seed (M2c); the run's job is checked below.
    expect(await t.app.get(OutboxRelay).tick()).toBeGreaterThanOrEqual(1);
    const queue = t.app.get<Queue>(AGENT_RUNS_QUEUE);
    const jobs = await queue.getJobs(['waiting']);
    const job = jobs.find((j) => j.data.runId === run.id);
    expect(job?.data).toMatchObject({ schemaVersion: '1', runId: run.id, idempotencyKey: `${run.id}:attempt:1` });
    expect(Object.keys(job!.data).sort()).toEqual(['idempotencyKey', 'runId', 'schemaVersion']); // identifiers only, no prompt/secrets

    const claimed = await claim(run.id);
    expect(claimed.status).toBe(200);
    expect(claimed.body.run).toMatchObject({ runId: run.id, attempt: 1, agent: { key: 'echo', version: '0.1.0' } });
    const token = claimed.body.capabilityToken as string;

    // Another worker cannot steal it; the same worker may re-claim (lost response).
    expect((await claim(run.id, 'worker-2')).status).toBe(409);
    expect((await claim(run.id, 'worker-1')).status).toBe(200);

    for (let i = 0; i < 3; i++) {
      const hb = await t.http.post(`/internal/v1/runs/${run.id}/heartbeat`).set(bearer(token)).send({ step: i, usageSoFar: usage(), status: 'running' });
      expect(hb.status).toBe(200);
      expect(hb.body.directive).toBe('continue');
    }

    const batch = { events: [1, 2, 3, 4, 5].map((n) => event(n, n % 2 ? 'message' : 'node')) };
    expect((await t.http.post(`/internal/v1/runs/${run.id}/events`).set(bearer(token)).send(batch)).body).toEqual({ accepted: 5 });
    expect((await t.http.post(`/internal/v1/runs/${run.id}/events`).set(bearer(token)).send(batch)).body).toEqual({ accepted: 0 }); // at-least-once delivery is deduplicated

    const result = { schemaVersion: '1', status: 'succeeded', output: { echo: 'hi' }, outputSchema: 'outputs/EchoOutput@1', handoffs: [], escalations: [], usage: usage(1234) };
    expect((await t.http.post(`/internal/v1/runs/${run.id}/complete`).set(bearer(token)).send(result)).body).toEqual({ status: 'SUCCEEDED' });
    expect((await t.http.post(`/internal/v1/runs/${run.id}/complete`).set(bearer(token)).send(result)).status).toBe(200); // idempotent

    const final = (await po.agent.get(`/api/v1/runs/${run.id}`)).body;
    expect(final).toMatchObject({ status: 'SUCCEEDED', heartbeatCount: 3, output: { echo: 'hi' }, durationMs: 1234 });
    expect(final).not.toHaveProperty('idempotencyKey');
    expect((await po.agent.get(`/api/v1/runs/${run.id}/events`)).body.items).toHaveLength(5);

    const { rows } = await infra.ownerPool.query(`SELECT action FROM audit.events WHERE subject_id = $1 ORDER BY seq`, [run.id]);
    expect(rows.map((r) => r.action)).toEqual(['run.created', 'run.claimed', 'run.completed']);
    expect((await t.app.get(AuditService).verify()).ok).toBe(true);
  });

  it('enforces Idempotency-Key semantics on run creation', async () => {
    const body = { agentKey: 'echo', purpose: 'idem', input: { a: 1 } };
    const send = (b: object, key = 'same-key') => po.agent.post('/api/v1/runs').set('x-csrf-token', po.csrf).set('Idempotency-Key', key).send(b);
    const first = await send(body);
    const replay = await send({ input: { a: 1 }, purpose: 'idem', agentKey: 'echo' }); // same body, different key order
    expect(first.status).toBe(201);
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(first.body.id);
    expect((await send({ ...body, purpose: 'different' })).body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await po.agent.post('/api/v1/runs').set('x-csrf-token', po.csrf).send(body)).body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect((await send({ agentKey: 'nope', purpose: 'x' }, 'k-unknown')).status).toBe(400);
  });

  it('a create that loses the Idempotency-Key race replays the winner instead of failing', async () => {
    const runs = t.app.get(RunsService);
    const body = { agentKey: 'echo', purpose: 'race', input: { n: 1 } };
    const { rows } = await infra.ownerPool.query('SELECT id FROM users LIMIT 1');
    const userId = rows[0].id as string;
    const winner = await runs.create(userId, body, 'race-key');
    // Simulate losing the race: the pre-check ran before the winner committed, so it saw nothing.
    const spy = vi.spyOn(runs as unknown as { findByIdempotencyKey: (k: string) => Promise<unknown> }, 'findByIdempotencyKey');
    spy.mockResolvedValueOnce(undefined);
    try {
      const loser = await runs.create(userId, body, 'race-key'); // insert hits the unique index → must replay
      expect(loser).toMatchObject({ created: false, run: { id: winner.run.id } });
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects contract violations and tokens for other runs', async () => {
    const a = await createRun();
    const b = await createRun();
    const tokenA = (await claim(a.id)).body.capabilityToken;
    await claim(b.id);
    const bad = await t.http.post(`/internal/v1/runs/${a.id}/heartbeat`).set(bearer(tokenA)).send({ step: -1, status: 'running' });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('CONTRACT_VIOLATION');
    const crossRun = await t.http.post(`/internal/v1/runs/${b.id}/heartbeat`).set(bearer(tokenA)).send({ step: 0, usageSoFar: usage(), status: 'running' });
    expect(crossRun.status).toBe(403);
    const sneaky = await t.http.post(`/internal/v1/runs/${a.id}/complete`).set(bearer(tokenA)).send({ schemaVersion: '1', status: 'merged', handoffs: [], escalations: [], usage: usage() });
    expect(sneaky.status).toBe(422);
  });

  it('cancel: queued runs cancel immediately; running runs get a cancel directive', async () => {
    const queued = await createRun();
    expect((await po.agent.post(`/api/v1/runs/${queued.id}/cancel`).set('x-csrf-token', po.csrf)).body.status).toBe('CANCELLED');
    expect((await claim(queued.id)).body.code).toBe('RUN_NOT_CLAIMABLE');

    const running = await createRun();
    const token = (await claim(running.id)).body.capabilityToken;
    await po.agent.post(`/api/v1/runs/${running.id}/cancel`).set('x-csrf-token', po.csrf);
    const hb = await t.http.post(`/internal/v1/runs/${running.id}/heartbeat`).set(bearer(token)).send({ step: 1, usageSoFar: usage(), status: 'running' });
    expect(hb.body.directive).toBe('cancel');
    await t.http.post(`/internal/v1/runs/${running.id}/complete`).set(bearer(token)).send({ schemaVersion: '1', status: 'cancelled', handoffs: [], escalations: [], usage: usage() });
    expect((await po.agent.get(`/api/v1/runs/${running.id}`)).body.status).toBe('CANCELLED');
  });

  it('pause → PAUSED, resume → re-queued with resumeFromCheckpoint', async () => {
    const run = await createRun();
    const token = (await claim(run.id)).body.capabilityToken;
    await po.agent.post(`/api/v1/runs/${run.id}/pause`).set('x-csrf-token', po.csrf);
    const hb = await t.http.post(`/internal/v1/runs/${run.id}/heartbeat`).set(bearer(token)).send({ step: 1, usageSoFar: usage(), status: 'running' });
    expect(hb.body.directive).toBe('pause');
    await t.http.post(`/internal/v1/runs/${run.id}/complete`).set(bearer(token)).send({ schemaVersion: '1', status: 'paused', handoffs: [], escalations: [], usage: usage() });
    expect((await po.agent.get(`/api/v1/runs/${run.id}`)).body.status).toBe('PAUSED');
    const resumed = (await po.agent.post(`/api/v1/runs/${run.id}/resume`).set('x-csrf-token', po.csrf)).body;
    expect(resumed).toMatchObject({ status: 'QUEUED', resumeFromCheckpoint: true, directive: 'continue' });
    expect((await claim(run.id)).body.run.resumeFromCheckpoint).toBe(true);
  });

  it('reaper: an expired lease → LOST + new attempt; the old attempt is fenced off; exhausted attempts escalate', async () => {
    const run = await createRun();
    const oldToken = (await claim(run.id)).body.capabilityToken;
    await infra.ownerPool.query(`UPDATE agent_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [run.id]);

    // An expired lease is rejected even before the reaper runs.
    const late = await t.http.post(`/internal/v1/runs/${run.id}/heartbeat`).set(bearer(oldToken)).send({ step: 1, usageSoFar: usage(), status: 'running' });
    expect(late.body.code).toBe('LEASE_LOST');

    const reaped = await t.app.get(ReaperService).reap();
    expect(reaped.lost).toContain(run.id);
    expect(reaped.retried).toHaveLength(1);
    const attempts = (await po.agent.get(`/api/v1/runs?rootRunId=${run.id}`)).body.items;
    expect(attempts.map((a: { attempt: number; status: string }) => [a.attempt, a.status])).toEqual([[1, 'LOST'], [2, 'QUEUED']]);
    expect(attempts[1]).toMatchObject({ parentRunId: run.id, resumeFromCheckpoint: true });

    // The old attempt can no longer report anything.
    const stale = await t.http.post(`/internal/v1/runs/${run.id}/complete`).set(bearer(oldToken)).send({ schemaVersion: '1', status: 'succeeded', handoffs: [], escalations: [], usage: usage() });
    expect(stale.body.code).toBe('RUN_NOT_ACTIVE');

    // Attempt 2 also dies: max attempts (2) reached → dead letter + escalation, no attempt 3.
    const second = attempts[1].id as string;
    await claim(second);
    await infra.ownerPool.query(`UPDATE agent_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [second]);
    const reaped2 = await t.app.get(ReaperService).reap();
    expect(reaped2.escalated).toEqual([second]);
    const { rows } = await infra.ownerPool.query('SELECT job_id FROM dead_letters WHERE job_id = $1', [second]);
    expect(rows).toHaveLength(1);
  });

  it('IN-165: a lease that ran out while the control plane was down gets a grace period at start', async () => {
    const run = await createRun();
    const token = (await claim(run.id)).body.capabilityToken;
    await infra.ownerPool.query(`UPDATE agent_runs SET lease_expires_at = now() - interval '10 seconds' WHERE id = $1`, [run.id]);
    expect(await t.app.get(ReaperService).graceAfterStart()).toBeGreaterThanOrEqual(1);
    expect((await t.app.get(ReaperService).reap()).lost).not.toContain(run.id);
    const beat = await t.http.post(`/internal/v1/runs/${run.id}/heartbeat`).set(bearer(token)).send({ step: 1, usageSoFar: usage(), status: 'running' });
    expect(beat.status).toBe(200);
  });

  it('IN-162: a run the PO asked to cancel whose lease then expires is CANCELLED, not retried', async () => {
    const run = await createRun();
    await claim(run.id);
    const asked = await po.agent.post(`/api/v1/runs/${run.id}/cancel`).set('x-csrf-token', po.csrf);
    expect(asked.status).toBe(200);
    await infra.ownerPool.query(`UPDATE agent_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [run.id]);
    const reaped = await t.app.get(ReaperService).reap();
    expect(reaped.retried).toEqual([]);
    const attempts = (await po.agent.get(`/api/v1/runs?rootRunId=${run.id}`)).body.items;
    expect(attempts.map((a: { attempt: number; status: string }) => [a.attempt, a.status])).toEqual([[1, 'CANCELLED']]);
    const { rows } = await infra.ownerPool.query('SELECT job_id FROM dead_letters WHERE job_id = $1', [run.id]);
    expect(rows).toHaveLength(0);
  });

  // M7c (doc 14 §4 "Redis restart … no lost runs"): a run whose BullMQ job is gone (Redis lost it) would stay QUEUED forever.
  /** Dispatches pending outbox rows, then makes the run and its dispatch look older than the redispatch threshold. */
  async function dispatchedAndAged(runId: string) {
    await t.app.get(OutboxRelay).tick();
    await infra.ownerPool.query(`UPDATE agent_runs SET updated_at = now() - interval '1 hour' WHERE id = $1`, [runId]);
    await infra.ownerPool.query(`UPDATE outbox_events SET dispatched_at = now() - interval '1 hour' WHERE type = 'run.dispatch' AND payload->>'runId' = $1`, [runId]);
  }
  const jobIdsOf = async (runId: string) =>
    (await infra.ownerPool.query<{ id: string }>(`SELECT id FROM outbox_events WHERE type = 'run.dispatch' AND payload->>'runId' = $1 ORDER BY created_at`, [runId])).rows.map((r) => r.id);

  it('a queued run whose job was lost is redispatched once and audited run.redispatched', async () => {
    const queue = t.app.get<Queue>(AGENT_RUNS_QUEUE);
    const run = await createRun();
    await dispatchedAndAged(run.id);
    const [jobId] = await jobIdsOf(run.id);
    await (await queue.getJob(jobId!))!.remove(); // as if Redis restarted without it
    const runs = t.app.get(RunsService);
    expect(await runs.redispatchLost()).toEqual([run.id]);
    await dispatchedAndAged(run.id); // the new job is in the queue now
    expect(await runs.redispatchLost()).toEqual([]);
    const ids = await jobIdsOf(run.id);
    expect(ids).toHaveLength(2);
    expect(await queue.getJob(ids[1]!)).toBeTruthy();
    const { rows } = await infra.ownerPool.query(`SELECT data FROM audit.events WHERE action = 'run.redispatched' AND subject_id = $1`, [run.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].data).toMatchObject({ lostJobId: jobId });
    expect((await claim(run.id)).status).toBe(200);
  });

  it('overlapping sweeps redispatch a lost job once (M7c final review I1)', async () => {
    const queue = t.app.get<Queue>(AGENT_RUNS_QUEUE);
    const run = await createRun();
    await dispatchedAndAged(run.id);
    const [jobId] = await jobIdsOf(run.id);
    await (await queue.getJob(jobId!))!.remove();
    const runs = t.app.get(RunsService);
    // Redis slow to answer (or down, so getJob waits): a second sweep starts while the first is still looking.
    const getJob = queue.getJob.bind(queue);
    const slow = vi.spyOn(queue, 'getJob').mockImplementation(async (id: string) => {
      await new Promise((ok) => setTimeout(ok, 400));
      return getJob(id);
    });
    try {
      const first = runs.redispatchLost();
      await new Promise((ok) => setTimeout(ok, 150));
      const second = runs.redispatchLost();
      const [a, b] = await Promise.all([first, second]);
      expect([...a, ...b].filter((id) => id === run.id)).toHaveLength(1);
    } finally {
      slow.mockRestore();
    }
    expect(await jobIdsOf(run.id)).toHaveLength(2);
  });

  it('a queued run whose job still exists is not redispatched', async () => {
    const run = await createRun();
    await dispatchedAndAged(run.id);
    expect(await t.app.get(RunsService).redispatchLost()).not.toContain(run.id);
    expect(await jobIdsOf(run.id)).toHaveLength(1);
  });

  it('a subscription usage limit waits for its reset: QUEUED again and again, no failure counted, no dead letter (IN-157)', async () => {
    const run = await createRun();
    const message = "Claude Code call failed (429): You've hit your 5-hour limit · resets 1:10am (UTC)";
    const report = { workerId: 'worker-1', error: { class: 'TRANSIENT_INFRA', code: 'LLM_UNAVAILABLE', message } };
    for (let i = 1; i <= 3; i++) { // more than RUN_MAX_INFRA_FAILURES (2)
      const token = (await claim(run.id)).body.capabilityToken;
      expect((await t.http.post(`/internal/v1/runs/${run.id}/fail`).set(bearer(token)).send(report)).body.status).toBe('QUEUED');
      await infra.ownerPool.query(`UPDATE outbox_events SET available_at = now() WHERE payload->>'runId' = $1`, [run.id]);
    }
    const { rows } = await infra.ownerPool.query(`SELECT infra_failures FROM agent_runs WHERE id = $1`, [run.id]);
    expect(rows[0].infra_failures).toBe(0);
    const { rows: dead } = await infra.ownerPool.query(`SELECT 1 FROM dead_letters WHERE job_id = $1`, [run.id]);
    expect(dead).toHaveLength(0);
  });

  it('transient infra failure → re-queued with backoff; repeated failures → FAILED + dead letter', async () => {
    const run = await createRun();
    const report = { workerId: 'worker-1', error: { class: 'TRANSIENT_INFRA', code: 'X', message: 'llm 503' } };
    let token = (await claim(run.id)).body.capabilityToken;
    expect((await t.http.post(`/internal/v1/runs/${run.id}/fail`).set(bearer(token)).send(report)).body.status).toBe('QUEUED');
    const { rows: delayed } = await infra.ownerPool.query(
      `SELECT available_at > now() AS delayed FROM outbox_events WHERE payload->>'idempotencyKey' = $1`,
      [`${run.id}:infra-retry:1`],
    );
    expect(delayed[0].delayed).toBe(true);
    token = (await claim(run.id)).body.capabilityToken;
    expect((await t.http.post(`/internal/v1/runs/${run.id}/fail`).set(bearer(token)).send(report)).body.status).toBe('FAILED');
  });
});

describe('secrets never reach the logs (M1 AC)', () => {
  it('no configured secret or issued token appears in any log line of this test file', async () => {
    const run = await createRun();
    const token = (await claim(run.id)).body.capabilityToken as string;
    const logs = t.logs.text();
    expect(logs.length).toBeGreaterThan(0);
    const secrets = [
      t.config.dbPassword,
      t.config.redisPassword!,
      t.config.serviceTokens.agentRuntime,
      t.config.serviceTokens.executor,
      t.config.kek.toString('base64'),
      t.config.tokenSigningKeyPem,
      token,
      po.csrf,
    ];
    for (const s of secrets) expect(logs).not.toContain(s);
  });
});
