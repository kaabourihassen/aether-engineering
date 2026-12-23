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

// M7c (M7 AC 4, IN-122): the quality dashboard's rates, each checked against data seeded inside and outside the range.
describe('quality metrics (M7 AC 4)', () => {
  const QFROM = '2026-05-01';
  const QTO = '2026-05-04';
  const IN = '2026-05-02T10:00:00Z';
  const OUT = '2026-05-06T10:00:00Z';
  let reviewer: string;

  async function task(projectId: string, kind = 'task'): Promise<string> {
    const id = newId();
    await q(`INSERT INTO tasks (id, project_id, key, kind, title, created_by_actor, status) VALUES ($1, $2, $3, $4, 'q', '{"type":"system","component":"test"}', 'IN_PROGRESS')`,
      [id, projectId, `Q-${++seq}`, kind]);
    return id;
  }
  async function finish(taskId: string, to: string, at: string): Promise<void> {
    await q(`INSERT INTO task_transitions (id, task_id, from_status, to_status, actor, task_version, occurred_at) VALUES ($1, $2, 'IN_PROGRESS', $3, '{"type":"system","component":"test"}', 1, $4)`,
      [newId(), taskId, to, at]);
    await q('UPDATE tasks SET status = $2 WHERE id = $1', [taskId, to]);
  }
  async function pullRequest(projectId: string): Promise<{ pr: string; taskId: string }> {
    const repo = newId();
    await q(`INSERT INTO repositories (id, project_id, full_name, default_branch) VALUES ($1, $2, $3, 'main')`, [repo, projectId, `acme/q${++seq}`]);
    const taskId = await task(projectId);
    const pr = newId();
    await q(`INSERT INTO pull_requests (id, task_id, repository_id, number, github_node_id, url, title, head_branch, base_branch, head_sha, base_sha, state, author_agent_id, last_synced_at)
             VALUES ($1, $2, $3, $4, $5, 'https://x', 't', 'h', 'main', 'a', 'b', 'open', $6, now())`, [pr, taskId, repo, seq, `n${seq}`, reviewer]);
    return { pr, taskId };
  }
  async function review(pr: string, kind: 'code' | 'security', outcome: string, at: string): Promise<void> {
    const r = await run({ agentKey: 'code-reviewer', projectId: null });
    await q(`INSERT INTO reviews (id, pull_request_id, run_id, reviewer_agent_id, kind, head_sha, outcome, summary, report, created_at) VALUES ($1, $2, $3, $4, $5, 'a', $6, 's', '{}', $7)`,
      [newId(), pr, r, reviewer, kind, outcome, at]);
  }
  async function qa(pr: { pr: string; taskId: string }, verdict: string, at: string): Promise<void> {
    const r = await run({ agentKey: 'qa-engineer', projectId: null });
    await q(`INSERT INTO qa_reports (id, task_id, pull_request_id, run_id, head_sha, verdict, report, all_criteria_verified, created_at) VALUES ($1, $2, $3, $4, 'a', $5, '{}', true, $6)`,
      [newId(), pr.taskId, pr.pr, r, verdict, at]);
  }
  async function finishedRun(status: string, durationMs: number, at: string): Promise<void> {
    const id = await run({ agentKey: 'backend-developer', projectId: null, status, durationMs });
    await q('UPDATE agent_runs SET finished_at = $2 WHERE id = $1', [id, at]);
    await call(id, 'claude-opus-5-5', '0.01', at, { input: 700, output: 70 });
  }

  beforeAll(async () => {
    reviewer = (await q("SELECT id FROM agents WHERE key = 'code-reviewer'")).rows[0].id as string;
    const p = await project('Quality');
    for (const to of ['DONE', 'DONE', 'REJECTED', 'CANCELLED']) await finish(await task(p), to, IN);
    await finish(await task(p), 'DONE', OUT); // outside the range
    await finish(await task(p, 'story'), 'DONE', IN); // not a task
    const pr = await pullRequest(p);
    for (const o of ['APPROVED', 'CHANGES_REQUESTED', 'REJECTED', 'APPROVED_WITH_COMMENTS']) await review(pr.pr, 'code', o, IN);
    await review(pr.pr, 'code', 'CHANGES_REQUESTED', OUT);
    for (const o of ['PASS', 'BLOCK', 'PASS_WITH_FINDINGS']) await review(pr.pr, 'security', o, IN);
    for (const v of ['PASSED', 'FAILED', 'FAILED']) await qa(pr, v, IN);
    await qa(pr, 'PASSED', OUT);
    await finishedRun('SUCCEEDED', 1000, IN);
    await finishedRun('FAILED', 3000, IN);
    await finishedRun('NEEDS_HUMAN', 9000, OUT);
  });

  it('quality metrics match independent queries over seeded data (M7 AC 4)', async () => {
    const res = await agent.get(`/api/v1/metrics/quality?from=${QFROM}&to=${QTO}`).expect(200);
    const blocked = Number((await q("SELECT count(*) AS n FROM tasks WHERE kind = 'task' AND status = 'BLOCKED'")).rows[0].n);
    expect(res.body).toEqual({
      from: QFROM, to: QTO,
      tasks: { finished: 4, done: 2, completionRate: 0.5 },
      codeReviews: { total: 4, rejected: 2, rejectionRate: 0.5 },
      securityReviews: { total: 3, blocked: 1, blockRate: 1 / 3 },
      qa: { total: 3, failed: 2, failureRate: 2 / 3 },
      runs: { finished: 2, avgDurationMs: 2000 },
      tokens: { input: 1400, output: 140 },
      blockedTasks: blocked,
    });
  });

  it('quality metrics are null over an empty range', async () => {
    const res = await agent.get('/api/v1/metrics/quality?from=2025-01-01&to=2025-01-03').expect(200);
    expect(res.body).toMatchObject({
      tasks: { finished: 0, done: 0, completionRate: null },
      codeReviews: { total: 0, rejected: 0, rejectionRate: null },
      securityReviews: { total: 0, blocked: 0, blockRate: null },
      qa: { total: 0, failed: 0, failureRate: null },
      runs: { finished: 0, avgDurationMs: null },
      tokens: { input: 0, output: 0 },
    });
  });
});

