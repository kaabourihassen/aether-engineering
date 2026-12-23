import { OutboxRelay } from '../../src/outbox/outbox.relay.js';
import { bearer, createOwner, type Infra, login, startApp, startInfra, type TestApp, usage } from './harness.js';

let infra: Infra;
let t: TestApp;
let po: Awaited<ReturnType<typeof login>>;
let seq = 0;

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
  po = await login(t);
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

async function createProject(): Promise<string> {
  const key = `PC${++seq}`;
  const res = await po.agent.post('/api/v1/projects').set('x-csrf-token', po.csrf).send({ key, name: `Controls ${seq}` });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

/** A run bound to the project (POST /runs makes project-less runs; the binding is what the workflow sets). */
async function createRun(projectId: string): Promise<string> {
  const res = await po.agent.post('/api/v1/runs').set('x-csrf-token', po.csrf).set('Idempotency-Key', `pc-${++seq}`).send({ agentKey: 'echo', purpose: 'test', input: { durationSeconds: 1 } });
  expect(res.status).toBe(201);
  await infra.ownerPool.query('UPDATE agent_runs SET project_id = $2 WHERE id = $1', [res.body.id, projectId]);
  return res.body.id as string;
}

const claim = (runId: string) => t.http.post(`/internal/v1/runs/${runId}/claim`).set(bearer(t.config.serviceTokens.agentRuntime)).send({ workerId: 'worker-1', runtimeVersion: '0.1.0' });
const heartbeat = (runId: string, token: string) => t.http.post(`/internal/v1/runs/${runId}/heartbeat`).set(bearer(token)).send({ step: 1, usageSoFar: usage(), status: 'running' });
const runOf = async (runId: string) => (await po.agent.get(`/api/v1/runs/${runId}`)).body as { status: string; directive: string; resumeFromCheckpoint: boolean };
const pause = (projectId: string) => po.agent.post(`/api/v1/projects/${projectId}/pause`).set('x-csrf-token', po.csrf);
const resume = (projectId: string) => po.agent.post(`/api/v1/projects/${projectId}/resume`).set('x-csrf-token', po.csrf);

async function auditOf(action: string, projectId: string) {
  const { rows } = await infra.ownerPool.query('SELECT data FROM audit.events WHERE action = $1 AND subject_id = $2', [action, projectId]);
  return rows as { data: Record<string, unknown> }[];
}

describe('project pause and resume (M6 AC 3)', () => {
  it('pause: active runs get the pause directive at their next heartbeat, queued runs become PAUSED, project is paused', async () => {
    const projectId = await createProject();
    const active = await createRun(projectId);
    const token = (await claim(active)).body.capabilityToken as string;
    const queued = await createRun(projectId);
    const other = await createRun(await createProject()); // another project's run is untouched

    const res = await pause(projectId);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: projectId, status: 'paused' });

    expect((await heartbeat(active, token)).body.directive).toBe('pause');
    expect(await runOf(queued)).toMatchObject({ status: 'PAUSED' });
    expect(await runOf(other)).toMatchObject({ status: 'QUEUED', directive: 'continue' });
    expect((await po.agent.get(`/api/v1/projects/${projectId}`)).body.status).toBe('paused');
    expect(await auditOf('project.paused', projectId)).toEqual([{ data: { directed: 1, paused: 1 } }]);
  });

  it('a resume before the next heartbeat withdraws the pause directive (review I-2)', async () => {
    const projectId = await createProject();
    const active = await createRun(projectId);
    const token = (await claim(active)).body.capabilityToken as string;
    await pause(projectId);
    expect((await resume(projectId)).status).toBe(200);
    expect((await heartbeat(active, token)).body.directive).toBe('continue');
    expect(await runOf(active)).toMatchObject({ status: 'RUNNING', directive: 'continue' });
    expect(await auditOf('project.resumed', projectId)).toEqual([{ data: { resumed: 0, continued: 1 } }]);
  });

  it('a pause that loses a deadlock to a transaction holding its run is retried, not a 500 (review I-1)', async () => {
    const projectId = await createProject();
    const active = await createRun(projectId);
    await claim(active);
    const other = await infra.ownerPool.connect();
    try {
      // What a completing breakdown run does: its run locked first, then the project row (task_seq).
      await other.query('BEGIN');
      await other.query('SELECT id FROM agent_runs WHERE id = $1 FOR UPDATE', [active]);
      const paused = pause(projectId).then((r) => r);
      await new Promise((r) => setTimeout(r, 300)); // the pause now holds the project and waits for the run
      await other.query('UPDATE projects SET task_seq = task_seq + 1 WHERE id = $1', [projectId]); // the cycle: Postgres aborts the pause
      await other.query('COMMIT');
      const res = await paused;
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('paused');
    } finally {
      other.release();
    }
    expect(await runOf(active)).toMatchObject({ directive: 'pause' });
  });

  it('a queued run of a paused project is refused at claim and parked PAUSED', async () => {
    const projectId = await createProject();
    expect((await pause(projectId)).status).toBe(200);
    const run = await createRun(projectId);
    const res = await claim(run);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'RUN_NOT_CLAIMABLE', reason: 'PROJECT_PAUSED', status: 'PAUSED' });
    expect(await runOf(run)).toMatchObject({ status: 'PAUSED' });
  });

  it('resume: the project is active again and its paused runs are re-queued', async () => {
    const projectId = await createProject();
    const a = await createRun(projectId);
    const b = await createRun(projectId);
    await pause(projectId);
    const { rows: before } = await infra.ownerPool.query(`SELECT count(*)::int AS n FROM outbox_events WHERE type = 'run.dispatch' AND payload->>'runId' = ANY($1)`, [[a, b]]);

    const res = await resume(projectId);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('active');
    for (const id of [a, b]) expect(await runOf(id)).toMatchObject({ status: 'QUEUED', directive: 'continue', resumeFromCheckpoint: true });
    const { rows: after } = await infra.ownerPool.query(`SELECT count(*)::int AS n FROM outbox_events WHERE type = 'run.dispatch' AND payload->>'runId' = ANY($1)`, [[a, b]]);
    expect(after[0].n - before[0].n).toBe(2);
    expect(await auditOf('project.resumed', projectId)).toEqual([{ data: { resumed: 2, continued: 0 } }]);
    await t.app.get(OutboxRelay).tick();
    expect((await claim(a)).status).toBe(200);
  });

  it('a run of a paused project cannot be resumed alone', async () => {
    const projectId = await createProject();
    const run = await createRun(projectId);
    await pause(projectId);
    const res = await po.agent.post(`/api/v1/runs/${run}/resume`).set('x-csrf-token', po.csrf);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PROJECT_PAUSED');
    expect(await runOf(run)).toMatchObject({ status: 'PAUSED' });
  });

  it('refuses pause twice, resume of an active project, unknown, malformed and agent-token calls', async () => {
    const projectId = await createProject();
    expect((await resume(projectId)).body.code).toBe('PROJECT_NOT_PAUSED');
    await pause(projectId);
    const again = await pause(projectId);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('PROJECT_NOT_ACTIVE');
    expect((await pause('0193f2c1-7b2a-7cc0-8f00-00000000dead')).status).toBe(404);
    expect((await pause('nope')).status).toBe(400);
    const run = await createRun(projectId);
    const token = (await claim(run)).body; // refused: paused project
    expect(token.code).toBe('RUN_NOT_CLAIMABLE');
    const capability = (await t.http.post(`/internal/v1/runs/${await createRun(await createProject())}/claim`).set(bearer(t.config.serviceTokens.agentRuntime)).send({ workerId: 'w', runtimeVersion: '0.1.0' })).body.capabilityToken as string;
    expect((await t.http.post(`/api/v1/projects/${projectId}/resume`).set(bearer(capability))).status).toBe(401);
  });
});
