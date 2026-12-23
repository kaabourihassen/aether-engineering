import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { hashPassword } from '../../src/auth/password.js';
import { newId } from '../../src/common/ids.js';
import { bearer, createOwner, type Infra, login, startApp, startInfra, type TestApp } from './harness.js';

let infra: Infra;
let t: TestApp;
let po: Awaited<ReturnType<typeof login>>;
let seq = 0;

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra, { RUN_MAX_INFRA_FAILURES: '1' });
  await createOwner(t);
  po = await login(t);
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

const post = (path: string, body: unknown = {}) => po.agent.post(path).set('x-csrf-token', po.csrf).send(body as object);

/** A run whose one infrastructure failure exhausts its retries (RUN_MAX_INFRA_FAILURES=1): FAILED + a dead letter. */
async function deadRun(taskId?: string): Promise<{ runId: string; letterId: string }> {
  const created = await post('/api/v1/runs', { agentKey: 'echo', purpose: 'dlq', input: {} }).set('Idempotency-Key', `op-${++seq}`);
  const runId = created.body.id as string;
  if (taskId) await infra.ownerPool.query('UPDATE agent_runs SET task_id = $2 WHERE id = $1', [runId, taskId]);
  const token = (await t.http.post(`/internal/v1/runs/${runId}/claim`).set(bearer(t.config.serviceTokens.agentRuntime)).send({ workerId: 'w', runtimeVersion: '0.1.0' })).body.capabilityToken;
  const failed = await t.http.post(`/internal/v1/runs/${runId}/fail`).set(bearer(token)).send({ workerId: 'w', error: { class: 'TRANSIENT_INFRA', code: 'LLM_DOWN', message: 'llm 503' } });
  expect(failed.body.status).toBe('FAILED');
  const { rows } = await infra.ownerPool.query('SELECT id FROM dead_letters WHERE job_id = $1', [runId]);
  return { runId, letterId: rows[0].id as string };
}

async function loginAs(role: 'maintainer') {
  const email = `${role}-${++seq}@aether.test`;
  await infra.ownerPool.query('INSERT INTO users (id, email, display_name, role, password_hash) VALUES ($1, $2, $3, $4, $5)', [
    newId(), email, role, role, await hashPassword('another long passphrase'),
  ]);
  const a = request.agent(t.app.getHttpServer());
  const res = await a.post('/api/v1/auth/login').send({ email, password: 'another long passphrase' });
  return { a, csrf: res.body.csrfToken as string };
}

describe('dead letters (doc 09 /dead-letters)', () => {
  it('lists open dead letters newest first with their run', async () => {
    const first = await deadRun();
    const second = await deadRun();
    const res = await po.agent.get('/api/v1/dead-letters');
    expect(res.status).toBe(200);
    const ids = (res.body.items as { id: string }[]).map((i) => i.id);
    expect(ids.indexOf(second.letterId)).toBeLessThan(ids.indexOf(first.letterId));
    expect(res.body.items.find((i: { id: string }) => i.id === first.letterId)).toMatchObject({
      queue: 'agent-runs', jobId: first.runId, error: 'LLM_DOWN: llm 503', attempts: 1, resolvedAt: null, resolution: null,
      run: { id: first.runId, agentKey: 'echo', projectId: null, taskId: null, status: 'FAILED' },
    });
  });

  it('retry of a task-less run queues a new attempt and resolves the letter', async () => {
    const dead = await deadRun();
    const res = await post(`/api/v1/dead-letters/${dead.letterId}/retry`);
    expect(res.status).toBe(200);
    const { rows } = await infra.ownerPool.query('SELECT id, attempt, status, resume_from_checkpoint FROM agent_runs WHERE parent_run_id = $1', [dead.runId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ attempt: 2, status: 'QUEUED', resume_from_checkpoint: true });
    expect(res.body).toMatchObject({ id: dead.letterId, resolution: `retried:${rows[0].id}` });
    expect(res.body.resolvedAt).not.toBeNull();
    const { rows: dispatch } = await infra.ownerPool.query(`SELECT 1 FROM outbox_events WHERE type = 'run.dispatch' AND payload->>'runId' = $1`, [rows[0].id]);
    expect(dispatch).toHaveLength(1);
    const { rows: audit } = await infra.ownerPool.query(`SELECT data FROM audit.events WHERE action = 'dead_letter.retried' AND subject_id = $1`, [dead.letterId]);
    expect(audit).toEqual([{ data: { runId: dead.runId, newRunId: rows[0].id } }]);
    expect((await po.agent.get('/api/v1/dead-letters?status=resolved')).body.items.map((i: { id: string }) => i.id)).toContain(dead.letterId);
    expect((await po.agent.get('/api/v1/dead-letters')).body.items.map((i: { id: string }) => i.id)).not.toContain(dead.letterId);
  });

  it('refuses to retry a run that belongs to a task, or a letter already resolved', async () => {
    const tasked = await deadRun(randomUUID());
    const unsafe = await post(`/api/v1/dead-letters/${tasked.letterId}/retry`);
    expect(unsafe.status).toBe(409);
    expect(unsafe.body.code).toBe('DLQ_RETRY_UNSAFE');
    const resolved = await post(`/api/v1/dead-letters/${tasked.letterId}/resolve`, { note: 'task was re-planned' });
    expect(resolved.status).toBe(200);
    expect(resolved.body.resolution).toBe('resolved: task was re-planned');
    const again = await post(`/api/v1/dead-letters/${tasked.letterId}/retry`);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('DLQ_ALREADY_RESOLVED');
    expect((await post(`/api/v1/dead-letters/${tasked.letterId}/resolve`, { note: 'x' })).body.code).toBe('DLQ_ALREADY_RESOLVED');
  });

  it('validates, refuses a maintainer, unknown, malformed and agent-token calls', async () => {
    const dead = await deadRun();
    expect((await post(`/api/v1/dead-letters/${dead.letterId}/resolve`, { note: '' })).status).toBe(400);
    expect((await po.agent.get('/api/v1/dead-letters?status=bogus')).status).toBe(400);
    const m = await loginAs('maintainer');
    expect((await m.a.post(`/api/v1/dead-letters/${dead.letterId}/retry`).set('x-csrf-token', m.csrf)).status).toBe(403);
    expect((await m.a.get('/api/v1/dead-letters')).status).toBe(200);
    expect((await post(`/api/v1/dead-letters/${randomUUID()}/retry`)).status).toBe(404);
    expect((await post('/api/v1/dead-letters/nope/resolve', { note: 'x' })).status).toBe(400);
    const token = (await t.http.post(`/internal/v1/runs/${(await post('/api/v1/runs', { agentKey: 'echo', purpose: 'x', input: {} }).set('Idempotency-Key', `op-${++seq}`)).body.id}/claim`).set(bearer(t.config.serviceTokens.agentRuntime)).send({ workerId: 'w', runtimeVersion: '0.1.0' })).body.capabilityToken;
    expect((await t.http.get('/api/v1/dead-letters').set(bearer(token))).status).toBe(401);
    expect((await t.http.get('/api/v1/settings').set(bearer(token))).status).toBe(401);
  });
});

describe('settings (doc 09 /settings)', () => {
  it('report configuration and secret presence as booleans, never a secret value', async () => {
    const res = await po.agent.get('/api/v1/settings');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      modelAliases: expect.objectContaining({ coding: { provider: 'anthropic', model: 'claude-sonnet-5-5' } }),
      runLimits: { leaseSeconds: t.config.RUN_LEASE_SECONDS, heartbeatIntervalSeconds: t.config.RUN_HEARTBEAT_INTERVAL_SECONDS, maxAttempts: t.config.RUN_MAX_ATTEMPTS, maxInfraFailures: 1, planMaxAttempts: t.config.PLAN_MAX_ATTEMPTS },
      securityScanners: t.config.SECURITY_SCANNERS,
      embeddingModel: t.config.EMBEDDING_MODEL,
      github: { configured: t.config.github !== null, appSlug: t.config.github?.slug ?? null },
      secrets: { githubAppPrivateKey: t.config.github !== null, githubWebhookSecret: t.config.github !== null, evidenceSigningKey: true, tokenSigningKey: true },
      modelPricesPath: '/api/v1/settings/model-prices',
    });
    const body = JSON.stringify(res.body);
    for (const secret of [t.config.evidenceSigningKey, t.config.serviceTokens.agentRuntime, t.config.serviceTokens.executor, t.config.tokenSigningKeyPem, t.config.dbPassword]) {
      expect(body).not.toContain(secret);
    }
  });
});

describe('project repositories (doc 09 /projects/{id}/repositories)', () => {
  it("lists the project's repositories only", async () => {
    const mk = async (key: string) => (await post('/api/v1/projects', { key, name: key })).body.id as string;
    const a = await mk('REPA');
    const b = await mk('REPB');
    const repo = await post(`/api/v1/projects/${a}/repositories`, { fullName: 'acme/a', defaultBranch: 'main', enabled: false });
    expect(repo.status).toBe(201);
    await post(`/api/v1/projects/${b}/repositories`, { fullName: 'acme/b', defaultBranch: 'main', enabled: false });
    const res = await po.agent.get(`/api/v1/projects/${a}/repositories`);
    expect(res.status).toBe(200);
    expect(res.body.items.map((r: { fullName: string }) => r.fullName)).toEqual(['acme/a']);
    expect((await po.agent.get(`/api/v1/projects/${randomUUID()}/repositories`)).status).toBe(404);
  });
});
