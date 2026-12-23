import request from 'supertest';
import type TestAgent from 'supertest/lib/agent.js';
import { newId } from '../../src/common/ids.js';
import { createOwner, type Infra, login, startApp, startInfra, type TestApp } from './harness.js';

let infra: Infra;
let t: TestApp;
let agent: TestAgent;
let csrf: string;
let seq = 0;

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

const q = (sql: string, params: unknown[] = []) => infra.ownerPool.query(sql, params);

async function project(name: string): Promise<string> {
  const res = await agent.post('/api/v1/projects').set('x-csrf-token', csrf).send({ key: `M${++seq}`, name }).expect(201);
  return res.body.id as string;
}

async function run(o: { agentKey: string; projectId: string | null; status?: string; queuedAt?: string; durationMs?: number }): Promise<string> {
  const id = newId();
  await q(
    `INSERT INTO agent_runs (id, root_run_id, agent_key, agent_version, prompt_sha256, output_schema, model_policy, purpose, project_id, max_attempts,
       status, input, limits, idempotency_key, created_by, queued_at, duration_ms)
     VALUES ($1, $1, $2, '1.0.0', 'x', 'outputs/X@1', '{}', 'test', $3, 1, $4, '{}', '{}', $5, '{}', $6, $7)`,
    [id, o.agentKey, o.projectId, o.status ?? 'SUCCEEDED', `metrics-${id}`, o.queuedAt ?? '2026-03-02T10:00:00Z', o.durationMs ?? 1000],
  );
  return id;
}

async function call(runId: string, model: string, costUsd: string, occurredAt: string, tokens = { input: 100, output: 10 }): Promise<void> {
  await q(
    `INSERT INTO llm_calls (id, event_id, run_id, step, provider, model, input_tokens, output_tokens, cost_usd, latency_ms, occurred_at)
     VALUES ($1, $2, $3, 1, 'anthropic', $4, $5, $6, $7, 10, $8)`,
    [newId(), newId(), runId, model, tokens.input, tokens.output, costUsd, occurredAt],
  );
}

const sum = (xs: { costUsd: number }[]) => xs.reduce((a, x) => a + x.costUsd, 0);
const FROM = '2026-03-01';
const TO = '2026-03-04';

describe('metrics (M6a Task 2)', () => {
  let shop: string;
  beforeAll(async () => {
    shop = await project('Shop');
    const blog = await project('Blog');
    const r1 = await run({ agentKey: 'backend-developer', projectId: shop });
    const r2 = await run({ agentKey: 'code-reviewer', projectId: blog });
    const r3 = await run({ agentKey: 'project-manager', projectId: null });
    await call(r1, 'claude-opus-5-5', '0.123457', '2026-03-01T00:00:00Z'); // at `from`: included
    await call(r1, 'claude-sonnet-5-5', '0.200001', '2026-03-02T12:00:00Z');
    await call(r2, 'claude-opus-5-5', '0.333333', '2026-03-03T23:59:59Z');
    await call(r3, 'claude-haiku-5-5', '0.010101', '2026-03-02T08:00:00Z');
    await call(r2, 'claude-opus-5-5', '9.999999', '2026-03-04T00:00:00Z'); // at `to`: excluded
    await call(r1, 'claude-opus-5-5', '5.000000', '2026-02-28T23:59:59Z'); // before: excluded
  });

  it('the cost groups reconcile with llm_calls for a period (M6 AC 7)', async () => {
    const direct = Number(
      (await q(`SELECT sum(cost_usd) AS s FROM llm_calls WHERE occurred_at >= $1 AND occurred_at < $2`, [`${FROM}T00:00:00Z`, `${TO}T00:00:00Z`])).rows[0].s,
    );
    expect(direct).toBeCloseTo(0.666892, 6);
    for (const groupBy of ['day', 'project', 'agent', 'model']) {
      const res = await agent.get('/api/v1/metrics/costs').query({ from: FROM, to: TO, groupBy }).expect(200);
      expect(res.body.totalUsd).toBeCloseTo(direct, 6);
      expect(Math.abs(sum(res.body.groups) - res.body.totalUsd)).toBeLessThan(1e-6);
      expect(res.body.llmCalls).toBe(4);
    }
    const days = await agent.get('/api/v1/metrics/costs').query({ from: FROM, to: TO, groupBy: 'day' }).expect(200);
    expect(days.body.groups.map((g: { key: string }) => g.key)).toEqual(['2026-03-01', '2026-03-02', '2026-03-03']);
    const models = await agent.get('/api/v1/metrics/costs').query({ from: FROM, to: TO, groupBy: 'model' }).expect(200);
    expect(models.body.groups[0]).toMatchObject({ key: 'claude-opus-5-5', llmCalls: 2, inputTokens: 200, outputTokens: 20 });
    expect(models.body.groups[0].costUsd).toBeCloseTo(0.45679, 6);
  });

  it('calls of runs without a project are Unassigned', async () => {
    const res = await agent.get('/api/v1/metrics/costs').query({ from: FROM, to: TO, groupBy: 'project' }).expect(200);
    const unassigned = res.body.groups.find((g: { key: string | null }) => g.key === null);
    expect(unassigned).toMatchObject({ label: 'Unassigned', llmCalls: 1 });
    expect(unassigned.costUsd).toBeCloseTo(0.010101, 6);
    expect(res.body.groups.find((g: { key: string }) => g.key === shop).label).toBe('Shop');
  });

  it('an empty period is zero, not an error', async () => {
    const res = await agent.get('/api/v1/metrics/costs').query({ from: '2025-01-01', to: '2025-01-02', groupBy: 'day' }).expect(200);
    expect(res.body).toMatchObject({ totalUsd: 0, llmCalls: 0, groups: [] });
  });

  it('refuses a range over 366 days or backwards', async () => {
    await agent.get('/api/v1/metrics/costs').query({ from: '2025-01-01', to: '2026-03-01' }).expect(400);
    await agent.get('/api/v1/metrics/costs').query({ from: '2026-03-02', to: '2026-03-01' }).expect(400);
    await agent.get('/api/v1/metrics/costs').query({ groupBy: 'nonsense' }).expect(400);
  });

  it('final review: an impossible date is refused, naming its field', async () => {
    const bad = await agent.get('/api/v1/metrics/costs').query({ from: '2026-02-01', to: '2026-02-30' }).expect(400);
    expect(JSON.stringify(bad.body.errors)).toContain('"to"');
    await agent.get('/api/v1/metrics/costs').query({ from: '2026-13-01' }).expect(400);
  });

  it('final review: a lone from gets a 30-day window, not the default end', async () => {
    const res = await agent.get('/api/v1/metrics/costs').query({ from: '2025-06-01' }).expect(200);
    expect(res.body).toMatchObject({ from: '2025-06-01', to: '2025-07-01' });
  });

  it('defaults to the last 30 days', async () => {
    const res = await agent.get('/api/v1/metrics/costs').expect(200);
    const span = (Date.parse(res.body.to) - Date.parse(res.body.from)) / 86_400_000;
    expect(span).toBe(30);
    expect(res.body.groupBy).toBe('day');
  });

  it('agent metrics compute success rate and cost', async () => {
    for (const status of ['SUCCEEDED', 'SUCCEEDED', 'FAILED']) await run({ agentKey: 'qa-engineer', projectId: shop, status, durationMs: 2000 });
    await run({ agentKey: 'security-engineer', projectId: shop, status: 'RUNNING' });
    const res = await agent.get('/api/v1/metrics/agents').query({ from: FROM, to: TO }).expect(200);
    const by = (k: string) => res.body.items.find((i: { agentKey: string }) => i.agentKey === k);
    expect(by('qa-engineer')).toMatchObject({ runs: 3, succeeded: 2, failed: 1, avgDurationMs: 2000, costUsd: 0 });
    expect(by('qa-engineer').successRate).toBeCloseTo(2 / 3, 6);
    expect(by('security-engineer')).toMatchObject({ runs: 1, successRate: null });
    expect(by('backend-developer').costUsd).toBeCloseTo(0.323458, 6);
  });

  it('the overview counts active, blocked, running, pending and month-to-date spend', async () => {
    const p = await project('Ops');
    const mk = async (title: string) =>
      (await agent.post(`/api/v1/projects/${p}/tasks`).set('x-csrf-token', csrf).send({ kind: 'task', title, type: 'feature', requiredRole: 'backend' }).expect(201)).body
        .id as string;
    const [a, b, c] = [await mk('a'), await mk('b'), await mk('c')];
    await q(`UPDATE tasks SET status = 'BLOCKED', blocked_reason = 'waiting on keys' WHERE id = $1`, [a]);
    await q(`UPDATE tasks SET status = 'DONE' WHERE id = $1`, [b]);
    await q(`UPDATE tasks SET status = 'READY' WHERE id = $1`, [c]);
    await q(
      `INSERT INTO approvals (id, project_id, kind, subject_type, subject_id, summary, details, requested_by) VALUES ($1, $2, 'plan', 'plan', $3, 's', '{}', '{}')`,
      [newId(), p, newId()],
    );
    const live = await run({ agentKey: 'tech-lead', projectId: p, status: 'RUNNING', queuedAt: new Date().toISOString() });
    await call(live, 'claude-opus-5-5', '1.250000', new Date().toISOString());

    const res = await agent.get('/api/v1/overview').expect(200);
    expect(res.body.activeTasksByStatus).toMatchObject({ BLOCKED: 1, READY: 1 });
    expect(res.body.activeTasksByStatus.DONE).toBeUndefined();
    expect(res.body.blockedTasks.count).toBe(1);
    expect(res.body.blockedTasks.items[0]).toMatchObject({ id: a, title: 'a', projectId: p, blockedReason: 'waiting on keys' });
    expect(res.body.runningAgents).toContainEqual({ agentKey: 'tech-lead', runs: 1 });
    expect(res.body.runningAgents).toContainEqual({ agentKey: 'security-engineer', runs: 1 });
    expect(res.body.pendingApprovals).toBe(1);
    expect(res.body.spendMonthToDateUsd).toBeCloseTo(1.25, 6);
    expect(res.body.projects).toBe(3);
  });

  it('metrics need a session', async () => {
    const anon = request(t.app.getHttpServer());
    await anon.get('/api/v1/overview').expect(401);
    await anon.get('/api/v1/metrics/costs').expect(401);
    await anon.get('/api/v1/metrics/agents').expect(401);
  });
});
