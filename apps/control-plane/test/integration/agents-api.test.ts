import request from 'supertest';
import type TestAgent from 'supertest/lib/agent.js';
import { hashPassword } from '../../src/auth/password.js';
import { newId } from '../../src/common/ids.js';
import { bearer, createOwner, type Infra, login, startApp, startInfra, type TestApp } from './harness.js';

let infra: Infra;
let t: TestApp;
let agent: TestAgent;
let csrf: string;
let seq = 0;

const DOC05_KEYS = [
  'project-manager', 'tech-lead', 'backend-developer', 'frontend-developer', 'ai-engineer', 'devops-engineer',
  'code-reviewer', 'qa-engineer', 'security-engineer', 'release-manager',
];

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
  ({ agent, csrf } = await login(t));
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

const createRun = (agentKey: string, input: Record<string, unknown> = { durationSeconds: 0 }) =>
  agent.post('/api/v1/runs').set('x-csrf-token', csrf).set('Idempotency-Key', `k-${++seq}`).send({ agentKey, purpose: 'test', input });
const claim = (runId: string) =>
  t.http.post(`/internal/v1/runs/${runId}/claim`).set(bearer(t.config.serviceTokens.agentRuntime)).send({ workerId: 'w-1', runtimeVersion: '0.1.0' });
const setEnabled = (key: string, enabled: boolean) => agent.patch(`/api/v1/agents/${key}`).set('x-csrf-token', csrf).send({ enabled });

async function loginAs(role: 'maintainer') {
  const email = `${role}-${++seq}@aether.test`;
  await infra.ownerPool.query(`INSERT INTO users (id, email, display_name, role, password_hash) VALUES ($1, $2, $3, $4, $5)`, [
    newId(), email, role, role, await hashPassword('another long passphrase'),
  ]);
  const a = request.agent(t.app.getHttpServer());
  const res = await a.post('/api/v1/auth/login').send({ email, password: 'another long passphrase' });
  return { a, token: res.body.csrfToken as string };
}

describe('agents API (M2 AC 1)', () => {
  it('lists the 10 doc-05 agents (+ echo), each with active version, prompt hash and output schema', async () => {
    const res = await agent.get('/api/v1/agents');
    expect(res.status).toBe(200);
    const items = res.body.items as Array<{ key: string; enabled: boolean; activeVersion: string; promptSha256: string; outputSchema: string; roleClass: string }>;
    expect(items.map((i) => i.key).sort()).toEqual([...DOC05_KEYS, 'echo', 'bug-reproducer'].sort());
    for (const i of items) {
      expect(i.promptSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(i.outputSchema).toMatch(/^outputs\/[A-Za-z]+@1$/);
      expect(i.enabled).toBe(true);
    }
    expect(items.find((i) => i.key === 'code-reviewer')).toMatchObject({ activeVersion: '1.1.0', roleClass: 'reviewer', outputSchema: 'outputs/ReviewReport@1' });
    expect(items.find((i) => i.key === 'security-engineer')).toMatchObject({ activeVersion: '1.1.0', roleClass: 'security', outputSchema: 'outputs/SecurityReport@1' });
  });

  it('shows one agent with its definition, prompt text and version history; unknown key → 404', async () => {
    const res = await agent.get('/api/v1/agents/tech-lead');
    expect(res.status).toBe(200);
    expect(res.body.definition.purposes).toEqual({ breakdown: 'outputs/TaskBreakdown@1', adr_revision: 'outputs/AdrRevision@1' });
    expect(res.body.prompt).toContain('# Role: Tech Lead');
    expect(res.body.versions).toEqual([expect.objectContaining({ version: '1.1.0', active: true })]);
    expect((await agent.get('/api/v1/agents/nobody')).status).toBe(404);
  });

  it('disabling an agent refuses new runs; re-enabling allows them; both audited; a maintainer gets 403', async () => {
    expect((await setEnabled('backend-developer', false)).status).toBe(200);
    const refused = await createRun('backend-developer');
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('POLICY_DENIED');
    expect((await setEnabled('backend-developer', true)).body).toMatchObject({ key: 'backend-developer', enabled: true });
    expect((await createRun('backend-developer')).status).toBe(201);
    const { rows } = await infra.ownerPool.query(
      `SELECT action FROM audit.events WHERE action IN ('agent.disabled','agent.enabled') ORDER BY seq`,
    );
    expect(rows.map((r) => r.action)).toEqual(['agent.disabled', 'agent.enabled']);
    const m = await loginAs('maintainer');
    expect((await m.a.patch('/api/v1/agents/echo').set('x-csrf-token', m.token).send({ enabled: false })).status).toBe(403);
  });

  it('a queued run of an agent disabled afterwards is cancelled at claim with AGENT_DISABLED (Review Focus 2)', async () => {
    const run = await createRun('echo');
    expect(run.status).toBe(201);
    await setEnabled('echo', false);
    try {
      const res = await claim(run.body.id);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('RUN_NOT_CLAIMABLE');
      const after = await agent.get(`/api/v1/runs/${run.body.id}`);
      expect(after.body.status).toBe('CANCELLED');
      expect(after.body.error).toMatchObject({ class: 'POLICY_DENIED', code: 'AGENT_DISABLED' });
    } finally {
      await setEnabled('echo', true);
    }
  });

  it('a model with no price refuses run creation, naming the model; echo (maxCostUsd 0) still works (Review Focus 3)', async () => {
    const { rows } = await infra.ownerPool.query(`DELETE FROM model_prices WHERE model = 'claude-sonnet-5-5' RETURNING *`);
    try {
      const res = await createRun('backend-developer');
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('POLICY_DENIED');
      expect(res.body.detail).toContain('claude-sonnet-5-5');
      expect((await createRun('echo')).status).toBe(201);
    } finally {
      for (const r of rows) {
        await infra.ownerPool.query(
          `INSERT INTO model_prices (provider, model, effective_from, input_per_mtok, output_per_mtok, cached_input_per_mtok) VALUES ($1,$2,$3,$4,$5,$6)`,
          [r.provider, r.model, r.effective_from, r.input_per_mtok, r.output_per_mtok, r.cached_input_per_mtok],
        );
      }
    }
  });

  it('a run stores the active version, its prompt hash and the resolved model policy; the claim carries models, effort and pricing', async () => {
    const res = await createRun('code-reviewer', { pr: 1 });
    expect(res.status).toBe(201);
    const { rows } = await infra.ownerPool.query(
      `SELECT r.agent_version_id, r.prompt_sha256, r.model_policy, r.limits, av.version, pv.sha256
         FROM agent_runs r JOIN agent_versions av ON av.id = r.agent_version_id JOIN prompt_versions pv ON pv.id = av.prompt_version_id
        WHERE r.id = $1`,
      [res.body.id],
    );
    expect(rows[0].version).toBe('1.1.0');
    expect(rows[0].prompt_sha256).toBe(rows[0].sha256);
    expect(rows[0].limits).toEqual({ maxSteps: 50, maxCostUsd: 5, wallClockSec: 3600, maxOutputTokens: 200000 });
    const claimed = await claim(res.body.id);
    expect(claimed.status).toBe(200);
    expect(claimed.body.run.agent.modelPolicy).toEqual({
      primary: 'reasoning-high',
      fallback: 'coding',
      models: { primary: 'claude-opus-5-5', fallback: 'claude-sonnet-5-5' },
      effort: 'high',
    });
    expect(claimed.body.run.pricing).toEqual({
      'claude-opus-5-5': { inputPerMtok: 4, outputPerMtok: 20, cachedInputPerMtok: 0.2 },
      'claude-sonnet-5-5': { inputPerMtok: 2, outputPerMtok: 10, cachedInputPerMtok: 0.1 },
    });
    expect(claimed.body.run.allowedTools).toContain('review.submit');
  });

  it('activating an unknown version → 404; a version this deployment does not ship → 409 POLICY_DENIED / VERSION_NOT_DEPLOYED (final review)', async () => {
    expect((await agent.post('/api/v1/agents/qa-engineer/versions/9.9.9/activate').set('x-csrf-token', csrf)).status).toBe(404);
    // Publish 9.0.0 directly (as a later sync would) and activate it.
    const { rows } = await infra.ownerPool.query(
      `SELECT a.id AS agent_id, av.definition, av.prompt_version_id FROM agents a JOIN agent_versions av ON av.id = a.active_version_id WHERE a.key = 'qa-engineer'`,
    );
    const def = { ...rows[0].definition, version: '9.0.0' };
    await infra.ownerPool.query(`INSERT INTO agent_versions (id, agent_id, version, definition, prompt_version_id) VALUES ($1,$2,'9.0.0',$3,$4)`, [
      newId(), rows[0].agent_id, def, rows[0].prompt_version_id,
    ]);
    // The runtime ships only the deployed agents/ files: activating 9.0.0 would make every run fail AGENT_UNAVAILABLE.
    const act = await agent.post('/api/v1/agents/qa-engineer/versions/9.0.0/activate').set('x-csrf-token', csrf);
    expect(act.status).toBe(409);
    expect(act.body).toMatchObject({ code: 'POLICY_DENIED', reason: 'VERSION_NOT_DEPLOYED' });
    // Re-activating the deployed version is a no-op that succeeds.
    const same = await agent.post('/api/v1/agents/qa-engineer/versions/1.1.0/activate').set('x-csrf-token', csrf);
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ key: 'qa-engineer', activeVersion: '1.1.0' });
    const run = await createRun('qa-engineer');
    const runs = await agent.get('/api/v1/agents/qa-engineer/runs');
    expect(runs.body.items.map((i: { id: string }) => i.id)).toContain(run.body.id);
  });

  it('a queued run pinned to a version that is no longer active is cancelled at claim with AGENT_VERSION_RETIRED (final review)', async () => {
    const run = await createRun('echo');
    expect(run.status).toBe(201);
    // As after a redeploy that activated another version: point echo at a different (newly published) version row.
    const { rows } = await infra.ownerPool.query(
      `SELECT a.id AS agent_id, a.active_version_id, av.definition, av.prompt_version_id FROM agents a JOIN agent_versions av ON av.id = a.active_version_id WHERE a.key = 'echo'`,
    );
    const newVersion = newId();
    await infra.ownerPool.query(`INSERT INTO agent_versions (id, agent_id, version, definition, prompt_version_id) VALUES ($1,$2,'0.2.0',$3,$4)`, [
      newVersion, rows[0].agent_id, { ...rows[0].definition, version: '0.2.0' }, rows[0].prompt_version_id,
    ]);
    await infra.ownerPool.query('UPDATE agents SET active_version_id = $1 WHERE id = $2', [newVersion, rows[0].agent_id]);
    try {
      const res = await claim(run.body.id);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('RUN_NOT_CLAIMABLE');
      const after = await agent.get(`/api/v1/runs/${run.body.id}`);
      expect(after.body.status).toBe('CANCELLED');
      expect(after.body.error).toMatchObject({ class: 'POLICY_DENIED', code: 'AGENT_VERSION_RETIRED' });
    } finally {
      await infra.ownerPool.query('UPDATE agents SET active_version_id = $1 WHERE id = $2', [rows[0].active_version_id, rows[0].agent_id]);
    }
  });
});
