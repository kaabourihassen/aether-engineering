/**
 * M7c (TH10, U-15): per-task and per-project budgets, enforced by the control plane (the cost authority, IN-19).
 * A claim of a run whose task or project budget is spent is refused and the task blocked BUDGET_EXCEEDED; otherwise
 * the run's cost limit is lowered to what the budgets have left; the scheduler does not assign a task over budget.
 */
import request from 'supertest';
import type { Actor } from '../../src/audit/audit-hash.js';
import { hashPassword } from '../../src/auth/password.js';
import { newId } from '../../src/common/ids.js';
import { DB, type Db } from '../../src/database/database.module.js';
import type { TaskRow } from '../../src/database/schema.js';
import { ProjectsService } from '../../src/projects/projects.service.js';
import { RepositoriesService } from '../../src/repositories/repositories.service.js';
import { RunsService } from '../../src/runs/runs.service.js';
import { SchedulerService } from '../../src/scheduler/scheduler.service.js';
import { TasksService } from '../../src/tasks/tasks.service.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { WorkflowHooks } from '../../src/workflow/policy-hooks.js';
import { bearer, createOwner, type Infra, login, OWNER, startApp, startInfra, type TestApp } from './harness.js';
import { executorUp } from './runtime-sim.js';

let infra: Infra;
let t: TestApp;
let po: Actor;
let poHttp: Awaited<ReturnType<typeof login>>;
let seq = 0;
const sys: Actor = { type: 'system', component: 'test' };
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await infra.ownerPool.query(text, params)).rows as T[];

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
  poHttp = await login(t);
  po = { type: 'human', userId: (await q<{ id: string }>('SELECT id FROM users WHERE email = $1', [OWNER.email]))[0]!.id };
});
beforeEach(() => executorUp(t));
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

async function project(budgets: { monthly?: number; perTask?: number } = {}) {
  const projectId = (await t.app.get(ProjectsService).create({ key: `BG${++seq}`, name: `Budgets ${seq}` }, po)).id;
  const repoId = (await t.app.get(RepositoriesService).connect(projectId, { fullName: `acme/bg${seq}`, defaultBranch: 'main', enabled: true }, po)).id;
  await q('UPDATE projects SET budget_usd_monthly = $2, budget_usd_per_task = $3 WHERE id = $1', [projectId, budgets.monthly ?? null, budgets.perTask ?? null]);
  return { projectId, repoId };
}

async function readyTask(p: { projectId: string; repoId: string }): Promise<TaskRow> {
  const task = await t.app.get(TasksService).create(p.projectId, {
    kind: 'task', title: `Budget task ${++seq}`, requiredRole: 'backend', repositoryId: p.repoId, priority: 'P2', criteria: [{ ref: 'AC1', text: 'works' }],
  }, po);
  const workflow = t.app.get(WorkflowService);
  await workflow.transition({ taskId: task.id, to: 'PLANNING', actor: sys, expectedVersion: 0 });
  return (await workflow.transition({ taskId: task.id, to: 'READY', actor: po, expectedVersion: 1 })).task;
}

const workflowRun = (projectId: string, taskId: string | undefined, agentKey = 'backend-developer') =>
  t.app.get<Db>(DB).transaction((tx) =>
    t.app.get(RunsService).createForWorkflow(tx, { agentKey, purpose: 'implementation', input: {}, projectId, idempotencyKey: `bg:${++seq}`, ...(taskId ? { taskId } : {}) }, sys));

/** Spend recorded against a run of this project (and task), as the event ingest would store it. */
async function spend(projectId: string, taskId: string | undefined, usd: number, at = new Date()) {
  const run = await workflowRun(projectId, taskId, 'echo');
  await q(`INSERT INTO llm_calls (id, event_id, run_id, step, provider, model, input_tokens, output_tokens, cost_usd, latency_ms, occurred_at)
           VALUES ($1, $2, $3, 1, 'anthropic', 'claude-sonnet-5-5', 1, 1, $4, 1, $5)`, [newId(), newId(), run!.id, usd, at]);
}

const claimRes = (runId: string) =>
  t.http.post(`/internal/v1/runs/${runId}/claim`).set(bearer(t.config.serviceTokens.agentRuntime)).send({ workerId: 'w', runtimeVersion: '0.1.0' });
const taskOf = async (id: string) => (await q<{ status: string; blocked_reason: string | null }>('SELECT status, blocked_reason FROM tasks WHERE id = $1', [id]))[0]!;
const runOf = async (id: string) => (await q<{ status: string; error: { code?: string } | null }>('SELECT status, error FROM agent_runs WHERE id = $1', [id]))[0]!;

describe('budgets (TH10, U-15)', () => {
  it('claim of a run whose task budget is spent → 409 RUN_NOT_CLAIMABLE BUDGET_EXCEEDED, run NEEDS_HUMAN, task BLOCKED BUDGET_EXCEEDED, audited budget.exceeded', async () => {
    const p = await project({ perTask: 10 });
    const task = await readyTask(p);
    await spend(p.projectId, task.id, 10);
    const run = await workflowRun(p.projectId, task.id);
    const res = await claimRes(run!.id);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'RUN_NOT_CLAIMABLE', status: 'NEEDS_HUMAN', reason: 'BUDGET_EXCEEDED' }); // the run's status, as for PAUSED
    expect(res.body.detail).toMatch(/BUDGET_EXCEEDED/);
    expect(await runOf(run!.id)).toMatchObject({ status: 'NEEDS_HUMAN', error: { code: 'BUDGET_EXCEEDED' } });
    expect(await taskOf(task.id)).toEqual({ status: 'BLOCKED', blocked_reason: 'BUDGET_EXCEEDED' });
    const [audit] = await q<{ data: Record<string, unknown> }>(`SELECT data FROM audit.events WHERE action = 'budget.exceeded' AND subject_id = $1`, [run!.id]);
    expect(audit!.data).toMatchObject({ scope: 'task', limitUsd: 10, spentUsd: 10 });
  });

  it("claim of a run whose project's month budget is spent is refused the same way; last month's spend does not count", async () => {
    const p = await project({ monthly: 20 });
    const lastMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1) - 86_400_000);
    await spend(p.projectId, undefined, 500, lastMonth);
    const fine = await workflowRun(p.projectId, undefined);
    expect((await claimRes(fine!.id)).status).toBe(200);
    await spend(p.projectId, undefined, 20);
    const over = await workflowRun(p.projectId, undefined);
    const res = await claimRes(over!.id);
    expect(res.status).toBe(409);
    expect(res.body.detail).toMatch(/BUDGET_EXCEEDED/);
    expect(await runOf(over!.id)).toMatchObject({ status: 'NEEDS_HUMAN', error: { code: 'BUDGET_EXCEEDED' } });
  });

  it('claim lowers maxCostUsd to what the task budget has left', async () => {
    const p = await project({ perTask: 25 });
    const task = await readyTask(p);
    await spend(p.projectId, task.id, 24);
    const run = await workflowRun(p.projectId, task.id);
    const res = await claimRes(run!.id);
    expect(res.status).toBe(200);
    expect(res.body.run.limits.maxCostUsd).toBe(1); // the agent's own limit is 8
    const roomy = await project();
    const free = await workflowRun(roomy.projectId, undefined);
    expect((await claimRes(free!.id)).body.run.limits.maxCostUsd).toBe(8); // defaults (25 / 300) leave the agent's limit
  });

  it('a remainder below $0.0001 counts as spent: no run is handed a cost limit of 0 (final review I3)', async () => {
    const p = await project({ perTask: 10 });
    const task = await readyTask(p);
    await spend(p.projectId, task.id, 9.99997);
    const run = await workflowRun(p.projectId, task.id);
    const res = await claimRes(run!.id);
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe('BUDGET_EXCEEDED');
  });

  it('runs in flight reserve their cost limit: a later claim gets only what they leave, and waits QUEUED when nothing is left (final review I2)', async () => {
    const p = await project({ perTask: 10 });
    const task = await readyTask(p);
    const [a, b, c] = [await workflowRun(p.projectId, task.id), await workflowRun(p.projectId, task.id), await workflowRun(p.projectId, task.id)];
    expect((await claimRes(a!.id)).body.run.limits.maxCostUsd).toBe(8);
    expect((await claimRes(b!.id)).body.run.limits.maxCostUsd).toBe(2); // 10 − the 8 reserved by a
    const res = await claimRes(c!.id);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'RUN_NOT_CLAIMABLE', status: 'QUEUED', reason: 'BUDGET_RESERVED' });
    expect((await runOf(c!.id)).status).toBe('QUEUED');
    expect((await taskOf(task.id)).status).not.toBe('BLOCKED'); // not spent: it waits for the runs in flight
  });

  it('a refusal at claim ends the run like any other: the run-completed hooks see it (final review I4)', async () => {
    const seen: string[] = [];
    t.app.get(WorkflowHooks).onRunCompleted((_tx, run) => {
      seen.push(`${run.id}:${run.status}`);
      return Promise.resolve();
    });
    const p = await project({ monthly: 1 });
    await spend(p.projectId, undefined, 1);
    const run = await workflowRun(p.projectId, undefined);
    expect((await claimRes(run!.id)).status).toBe(409);
    expect(seen).toContain(`${run!.id}:NEEDS_HUMAN`);
  });

  it('the scheduler leaves a READY task of a project over budget READY', async () => {
    const p = await project({ monthly: 5 });
    const task = await readyTask(p);
    await spend(p.projectId, undefined, 5);
    const { assigned } = await t.app.get(SchedulerService).tick();
    expect(assigned.map((a) => a.taskId)).not.toContain(task.id);
    expect((await taskOf(task.id)).status).toBe('READY');
  });

  it('PATCH budgets: PO only (maintainer 403), validated (0, -1, 1.234 → 400), null resets to the default, audited', async () => {
    const p = await project();
    const patch = (agent: request.Agent, csrf: string, body: object) =>
      agent.patch(`/api/v1/projects/${p.projectId}`).set('x-csrf-token', csrf).send(body);
    const ok = await patch(poHttp.agent, poHttp.csrf, { budgetUsdMonthly: 120.5, budgetUsdPerTask: 10 });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ budgetUsdMonthly: '120.50', budgetUsdPerTask: '10.00' });
    for (const bad of [0, -1, 1.234]) expect((await patch(poHttp.agent, poHttp.csrf, { budgetUsdPerTask: bad })).status).toBe(400);
    expect((await patch(poHttp.agent, poHttp.csrf, { budgetUsdPerTask: null })).body.budgetUsdPerTask).toBeNull();
    const [audit] = await q<{ data: Record<string, unknown> }>(
      `SELECT data FROM audit.events WHERE action = 'project.budget_updated' AND subject_id = $1 ORDER BY seq LIMIT 1`, [p.projectId]);
    expect(audit!.data).toMatchObject({ before: { budgetUsdMonthly: null, budgetUsdPerTask: null }, after: { budgetUsdMonthly: '120.50', budgetUsdPerTask: '10.00' } });

    const email = `budget-maintainer-${++seq}@aether.test`;
    await q('INSERT INTO users (id, email, display_name, role, password_hash) VALUES ($1, $2, $3, $4, $5)', [newId(), email, 'm', 'maintainer', await hashPassword('another long passphrase')]);
    const m = request.agent(t.app.getHttpServer());
    const csrf = (await m.post('/api/v1/auth/login').send({ email, password: 'another long passphrase' })).body.csrfToken as string;
    expect((await patch(m, csrf, { budgetUsdMonthly: 1000 })).status).toBe(403);
  });
});
