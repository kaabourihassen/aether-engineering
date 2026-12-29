import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Actor } from '../../src/audit/audit-hash.js';
import { DB, type Db } from '../../src/database/database.module.js';
import type { TaskRow } from '../../src/database/schema.js';
import { OutboxRelay } from '../../src/outbox/outbox.relay.js';
import { ProjectsService } from '../../src/projects/projects.service.js';
import { RepositoriesService } from '../../src/repositories/repositories.service.js';
import { RunsService } from '../../src/runs/runs.service.js';
import { SchedulerService } from '../../src/scheduler/scheduler.service.js';
import { TasksService } from '../../src/tasks/tasks.service.js';
import { loadFacts } from '../../src/workflow/facts-loader.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { WorkspacesService } from '../../src/workspaces/workspaces.service.js';
import { AgentRegistryService } from '../../src/agents/agent-registry.service.js';
import { WorkflowHooks } from '../../src/workflow/policy-hooks.js';
import { bearer, createOwner, type Infra, login, OWNER, startApp, startInfra, type TestApp, usage } from './harness.js';
import { claim } from './runtime-sim.js';

/**
 * M3e (IN-63, IN-64): developer runs and the evidence T4/T5 are judged on. The executor is a fake: provisioning
 * answers READY and GET /v1/admin/workspaces/{id}/git answers whatever `gitState` holds.
 */
interface Seen { method: string; path: string; body: unknown }
const seen: Seen[] = [];
const gitState: Record<string, { headSha: string; ahead: number; dirty: boolean } | 'down'> = {};
let executor: Server;
let updateAnswer: Record<string, unknown> = { updated: false, conflict: false, conflicts: [], baseSha: 'b'.repeat(40), headSha: 'b'.repeat(40) };

const readBody = (req: IncomingMessage) =>
  new Promise<unknown>((resolve) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => resolve(raw ? JSON.parse(raw) : undefined));
  });

let infra: Infra;
let t: TestApp;
let po: Actor;
let seq = 0;
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await infra.ownerPool.query(text, params)).rows as T[];
const PROFILE = { sandboxImage: 'node', install: { argv: ['npm', 'ci'] }, suites: { unit: { argv: ['npm', 'test'] }, lint: { argv: ['npm', 'run', 'lint'] } } };
const BASE = 'b'.repeat(40);
const H = '1'.repeat(40);
const H2 = '2'.repeat(40);

beforeAll(async () => {
  executor = createServer((req, res) => {
    void readBody(req).then((body) => {
      seen.push({ method: req.method!, path: req.url!, body });
      const json = (status: number, b?: unknown) => {
        res.writeHead(status, { 'content-type': status < 300 ? 'application/json' : 'application/problem+json' });
        res.end(b === undefined ? undefined : JSON.stringify(b));
      };
      const git = /^\/v1\/admin\/workspaces\/([^/]+)\/git$/.exec(req.url!);
      if (req.method === 'GET' && git) {
        const st = gitState[git[1]!];
        if (!st) return json(404, { type: 'about:blank', title: 'Not found', status: 404, code: 'NOT_FOUND', detail: 'unknown' });
        if (st === 'down') return json(502, { type: 'about:blank', title: 'Upstream', status: 502, code: 'UPSTREAM_ERROR', detail: 'down' });
        return json(200, { branch: 'aether/x', headSha: st.headSha, baseSha: BASE, ahead: st.ahead, dirty: st.dirty, files: [], truncated: false });
      }
      const update = /^\/v1\/admin\/workspaces\/([^/]+)\/git:update-base$/.exec(req.url!);
      if (req.method === 'POST' && update) return json(200, updateAnswer);
      if (req.method === 'DELETE') return json(204);
      const b = body as { workspaceId: string; branch: string };
      return json(200, { workspaceId: b.workspaceId, branch: b.branch, baseSha: BASE, hostPath: `/var/lib/aether/workspaces/${b.workspaceId}` });
    });
  });
  await new Promise<void>((r) => executor.listen(0, '127.0.0.1', r));
  infra = await startInfra();
  t = await startApp(infra, { EXECUTOR_URL: `http://127.0.0.1:${(executor.address() as AddressInfo).port}` });
  await createOwner(t);
  po = { type: 'human', userId: (await q<{ id: string }>('SELECT id FROM users WHERE email = $1', [OWNER.email]))[0]!.id };
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
  await new Promise((r) => executor?.close(r));
});
beforeEach(() => {
  seen.length = 0;
});

async function assignedTask(): Promise<TaskRow> {
  const projects = t.app.get(ProjectsService);
  const projectId = (await projects.create({ key: `DV${++seq}`, name: `Development ${seq}` }, po)).id;
  const repo = await t.app.get(RepositoriesService).connect(projectId, {
    fullName: `acme/dv${seq}`, defaultBranch: 'main', enabled: true, cloneUrl: 'file:///var/lib/aether/sources/hello-node.git', executionProfile: PROFILE,
  }, po);
  const task = await t.app.get(TasksService).create(projectId, {
    kind: 'task', title: 'Build it', requiredRole: 'backend', repositoryId: repo.id, criteria: [{ ref: 'AC1', text: 'works' }],
  }, po);
  const workflow = t.app.get(WorkflowService);
  await workflow.transition({ taskId: task.id, to: 'PLANNING', actor: { type: 'system', component: 'test' }, expectedVersion: 0 });
  await workflow.transition({ taskId: task.id, to: 'READY', actor: po, expectedVersion: 1 });
  await t.app.get(SchedulerService).tick();
  return (await t.app.get(TasksService).get(task.id)).task;
}

const relay = () => t.app.get(OutboxRelay).tick();
const workspaceOf = async (taskId: string) => (await q<{ id: string; status: string }>('SELECT * FROM workspaces WHERE task_id = $1', [taskId]))[0]!;

async function testRun(workspaceId: string, suite: string, headSha: string, over: Partial<Record<'exit_code' | 'dirty' | 'scripts_changed' | 'timed_out' | 'fresh_install', unknown>> = {}) {
  const f = { exit_code: 0, dirty: false, scripts_changed: false, timed_out: false, fresh_install: true, ...over };
  const [ws] = await q<{ task_id: string; project_id: string }>('SELECT w.task_id, t.project_id FROM workspaces w JOIN tasks t ON t.id = w.task_id WHERE w.id = $1', [workspaceId]);
  const run = await t.app.get<Db>(DB).transaction((tx) => t.app.get(RunsService).createForWorkflow(tx, {
    agentKey: 'echo', purpose: 'test', input: {}, projectId: ws!.project_id, taskId: ws!.task_id, idempotencyKey: `dev-evidence:${++seq}`,
  }, { type: 'system', component: 'test' }));
  await q(
    `INSERT INTO test_runs (id, workspace_id, run_id, head_sha, suite, argv, sandbox_image, exit_code, duration_ms, executor_signature, started_at, timed_out, dirty, scripts_changed, fresh_install, record)
     VALUES (gen_random_uuid(), $1, $9, $2, $3, ARRAY['npm','test'], 'aether/sandbox-node:0.1.0', $4, 10, 'sig', now(), $5, $6, $7, $8, '{}')`,
    [workspaceId, headSha, suite, f.exit_code, f.timed_out, f.dirty, f.scripts_changed, f.fresh_install, run!.id],
  );
}

async function evidenceOf(taskId: string) {
  const db = t.app.get<Db>(DB);
  return db.transaction(async (tx) => {
    const task = (await t.app.get(TasksService).get(taskId)).task;
    return (await loadFacts(tx, task)).evidence;
  });
}

describe('T5 evidence (IN-63)', () => {
  it('evidence facts from the workspace and test_runs', async () => {
    const task = await assignedTask();
    await relay();
    const ws = await workspaceOf(task.id);
    expect(ws.status).toBe('READY');
    gitState[ws.id] = { headSha: H, ahead: 1, dirty: false };
    expect(await t.app.get(WorkspacesService).refreshHead(task.id)).toEqual({ headSha: H, ahead: 1, dirty: false });
    expect(seen.some((s) => s.method === 'GET' && s.path === `/v1/admin/workspaces/${ws.id}/git`)).toBe(true);

    await testRun(ws.id, 'unit', H);
    expect(await evidenceOf(task.id)).toMatchObject({ headSha: H, commitsAhead: 1, worktreeDirty: false, testRunsGreenOnHead: false });
    await testRun(ws.id, 'lint', H, { fresh_install: false });
    expect((await evidenceOf(task.id))?.testRunsGreenOnHead).toBe(false);
    for (const bad of [{ exit_code: 1 }, { dirty: true }, { scripts_changed: true }, { timed_out: true }]) {
      await testRun(ws.id, 'lint', H, bad);
      expect((await evidenceOf(task.id))?.testRunsGreenOnHead, JSON.stringify(bad)).toBe(false);
    }
    await testRun(ws.id, 'lint', H);
    expect((await evidenceOf(task.id))?.testRunsGreenOnHead).toBe(true);

    gitState[ws.id] = { headSha: H2, ahead: 2, dirty: true };
    await t.app.get(WorkspacesService).refreshHead(task.id);
    expect(await evidenceOf(task.id)).toMatchObject({ headSha: H2, commitsAhead: 2, worktreeDirty: true, testRunsGreenOnHead: false });
  });

  it('no evidence without a READY workspace; refreshHead is null when the executor cannot say', async () => {
    const task = await assignedTask();
    expect(await evidenceOf(task.id)).toBeNull(); // PROVISIONING until the relay runs
    await relay();
    const ws = await workspaceOf(task.id);
    gitState[ws.id] = 'down';
    expect(await t.app.get(WorkspacesService).refreshHead(task.id)).toBeNull();
  });
});

// ───────────── Task 2: activation, T4 on claim, completion (IN-64) ─────────────

const implementationRuns = (taskId: string) =>
  q<{ id: string; status: string; agent_key: string; input: Record<string, unknown>; error: { code?: string } | null }>(
    "SELECT * FROM agent_runs WHERE task_id = $1 AND purpose = 'implementation' ORDER BY queued_at, id", [taskId]);
const taskRow = async (taskId: string) => (await q<{ status: string; version: number; blocked_reason: string | null }>('SELECT * FROM tasks WHERE id = $1', [taskId]))[0]!;

async function readyWorkspaceTask(): Promise<{ task: TaskRow; workspaceId: string }> {
  const task = await assignedTask();
  await relay();
  const ws = await workspaceOf(task.id);
  expect(ws.status).toBe('READY');
  return { task, workspaceId: ws.id };
}

function report(taskId: string, headSha: string): Record<string, unknown> {
  return {
    taskId, branch: 'aether/x', headSha, objective: 'Build it', summary: 'Built it', filesChanged: [], technicalDecisions: [],
    testsExecuted: [], acceptanceCriteria: [], addressedFindings: [], knownLimitations: [], newDependencies: [],
  };
}

async function finish(runId: string, token: string, status: 'succeeded' | 'needs_human', output?: Record<string, unknown>) {
  return t.http.post(`/internal/v1/runs/${runId}/complete`).set(bearer(token)).send({
    schemaVersion: '1', status, handoffs: [], escalations: [], usage: usage(10),
    ...(output ? { output, outputSchema: 'outputs/ImplementationReport@1' } : {}),
    ...(status === 'needs_human' ? { error: { class: 'LIMIT_EXCEEDED', code: 'MAX_STEPS', message: 'exceeded 80 steps' } } : {}),
  });
}

/** An executor heartbeat (IN-58): `docker` as the executor reports it, `ageMs` old. */
async function executorHeartbeat(docker: 'up' | 'down', ageMs = 0): Promise<void> {
  await q('DELETE FROM worker_heartbeats WHERE kind = $1', ['executor']);
  const res = await t.http.post('/internal/v1/workers/heartbeat').set(bearer(t.config.serviceTokens.executor)).send({
    workerId: 'executor-dev', kind: 'executor', version: '0.1.0', capacity: 4, inFlight: 0, meta: { docker, running: 0 },
  });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  if (ageMs) await q("UPDATE worker_heartbeats SET last_seen_at = now() - ($1 || ' milliseconds')::interval WHERE kind = 'executor'", [String(ageMs)]);
}

describe('developer runs (IN-64)', () => {
  beforeEach(() => executorHeartbeat('up'));
  it('test_activation_is_single_under_both_triggers: one implementation run with the task, criteria and workspace', async () => {
    const { task, workspaceId } = await readyWorkspaceTask();
    const hooks = t.app.get(WorkflowHooks);
    const db = t.app.get<Db>(DB);
    await Promise.all([1, 2, 3].map(() => db.transaction((tx) => hooks.workspaceReady(tx, task.id))));
    const runs = await implementationRuns(task.id);
    expect(runs).toHaveLength(1);
    const [criterion] = await q<{ id: string }>('SELECT id FROM acceptance_criteria WHERE task_id = $1', [task.id]);
    expect(runs[0]).toMatchObject({ status: 'QUEUED', agent_key: 'backend-developer' });
    expect(runs[0]!.input).toMatchObject({
      taskId: task.id, title: 'Build it',
      criteria: [{ id: criterion!.id, ref: 'AC1', text: 'works' }],
      workspace: { id: workspaceId, baseRef: 'main', suites: ['lint', 'unit'] },
      context: {
        project: { key: expect.stringMatching(/^DV\d+$/), name: expect.stringMatching(/^Development /) },
        task: { key: task.key, title: 'Build it' }, repository: { full_name: expect.stringMatching(/^acme\/dv/) },
      },
    });
  });

  it('claim applies T4; completion with green evidence → IMPLEMENTATION_COMPLETE', async () => {
    const { task, workspaceId } = await readyWorkspaceTask();
    const [run] = await implementationRuns(task.id);
    const token = await claim(t, run!.id);
    expect((await taskRow(task.id)).status).toBe('IN_PROGRESS');
    expect(await q("SELECT 1 FROM audit.events WHERE action = 'task.transitioned' AND subject_id = $1 AND data->>'transition' = 'T4'", [task.id])).toHaveLength(1);
    gitState[workspaceId] = { headSha: H, ahead: 1, dirty: false };
    await testRun(workspaceId, 'unit', H);
    await testRun(workspaceId, 'lint', H);
    const done = await finish(run!.id, token, 'succeeded', report(task.id, H));
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect((await implementationRuns(task.id))[0]!.status).toBe('SUCCEEDED');
    expect((await taskRow(task.id)).status).toBe('IMPLEMENTATION_COMPLETE');
  });

  it('completion without evidence → run FAILED IMPLEMENTATION_INCOMPLETE, task BLOCKED', async () => {
    const { task, workspaceId } = await readyWorkspaceTask();
    const [run] = await implementationRuns(task.id);
    const token = await claim(t, run!.id);
    gitState[workspaceId] = { headSha: H2, ahead: 1, dirty: false }; // no test run on H2
    await finish(run!.id, token, 'succeeded', report(task.id, H2));
    const [after] = await implementationRuns(task.id);
    expect(after).toMatchObject({ status: 'FAILED', error: { code: 'IMPLEMENTATION_INCOMPLETE' } });
    const row = await taskRow(task.id);
    expect(row.status).toBe('BLOCKED');
    expect(row.blocked_reason).toMatch(/IMPLEMENTATION_INCOMPLETE/);
  });

  it('executor unable to report the head → complete answers 503 and changes nothing; the retry completes (final review I2)', async () => {
    const { task, workspaceId } = await readyWorkspaceTask();
    const [run] = await implementationRuns(task.id);
    const token = await claim(t, run!.id);
    gitState[workspaceId] = 'down';
    const refused = await finish(run!.id, token, 'succeeded', report(task.id, H));
    expect(refused.status).toBe(503);
    expect(refused.body).toMatchObject({ code: 'UPSTREAM_EXECUTOR' });
    expect((await implementationRuns(task.id))[0]!.status).toBe('CLAIMED'); // unchanged: still active
    expect((await taskRow(task.id)).status).toBe('IN_PROGRESS');
    gitState[workspaceId] = { headSha: H, ahead: 1, dirty: false };
    await testRun(workspaceId, 'unit', H);
    await testRun(workspaceId, 'lint', H);
    const done = await finish(run!.id, token, 'succeeded', report(task.id, H));
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect((await taskRow(task.id)).status).toBe('IMPLEMENTATION_COMPLETE');
  });

  it("another run's capability cannot make the control plane refresh this task's head (final review M1)", async () => {
    const a = await readyWorkspaceTask();
    const b = await readyWorkspaceTask();
    const [runA] = await implementationRuns(a.task.id);
    const [runB] = await implementationRuns(b.task.id);
    await claim(t, runA!.id);
    const tokenB = await claim(t, runB!.id);
    seen.length = 0;
    gitState[a.workspaceId] = { headSha: H2, ahead: 3, dirty: false };
    const res = await finish(runA!.id, tokenB, 'succeeded', report(a.task.id, H2));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(seen.filter((x) => x.path === `/v1/admin/workspaces/${a.workspaceId}/git`)).toHaveLength(0);
  });

  it('the workspace turns READY and the run is created in one transaction (final review I3)', async () => {
    const hooks = t.app.get(WorkflowHooks);
    let fail = true;
    const off = hooks.onWorkspaceReady(() => (fail ? Promise.reject(new Error('boom')) : Promise.resolve()));
    try {
      const task = await assignedTask();
      await relay(); // the hook throws: the READY update rolls back with it
      expect((await workspaceOf(task.id)).status).toBe('PROVISIONING');
      expect(await implementationRuns(task.id)).toHaveLength(0);
      fail = false;
      await q('UPDATE outbox_events SET available_at = now() WHERE dispatched_at IS NULL');
      await relay();
      expect((await workspaceOf(task.id)).status).toBe('READY');
      expect(await implementationRuns(task.id)).toHaveLength(1);
    } finally {
      off();
    }
  });

  it('an invalid report fails the run OUTPUT_SCHEMA_VIOLATION', async () => {
    const { task } = await readyWorkspaceTask();
    const [run] = await implementationRuns(task.id);
    const token = await claim(t, run!.id);
    await finish(run!.id, token, 'succeeded', { summary: 'no' });
    expect((await implementationRuns(task.id))[0]).toMatchObject({ status: 'FAILED', error: { code: 'REPORT_INVALID' } });
    expect((await taskRow(task.id)).status).toBe('BLOCKED');
  });

  it('needs_human run → task BLOCKED; PO unblock (T22 → IN_PROGRESS) starts implementation run #2', async () => {
    const { task } = await readyWorkspaceTask();
    const [run] = await implementationRuns(task.id);
    const token = await claim(t, run!.id);
    await finish(run!.id, token, 'needs_human');
    const blocked = await taskRow(task.id);
    expect(blocked.status).toBe('BLOCKED');
    expect(blocked.blocked_reason).toMatch(/MAX_STEPS/);
    await t.app.get(WorkflowService).transition({ taskId: task.id, to: 'IN_PROGRESS', actor: po, expectedVersion: blocked.version, reason: 'try again' });
    const runs = await implementationRuns(task.id);
    expect(runs.map((r) => r.status)).toEqual(['NEEDS_HUMAN', 'QUEUED']);
  });

  it("the PO's unblock first brings the task branch up to date with the default branch, and records it (IN-144)", async () => {
    const { task } = await readyWorkspaceTask();
    const [run] = await implementationRuns(task.id);
    await finish(run!.id, await claim(t, run!.id), 'needs_human');
    const blocked = await taskRow(task.id);
    const ws = await workspaceOf(task.id);
    updateAnswer = { updated: true, conflict: false, conflicts: [], baseSha: 'c'.repeat(40), headSha: 'd'.repeat(40) };
    const owner = await login(t);
    const res = await owner.agent.post(`/api/v1/tasks/${task.id}/transitions`).set('x-csrf-token', owner.csrf).set('If-Match', `"${blocked.version}"`)
      .send({ to: 'IN_PROGRESS', reason: 'the root package.json is on main now' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const calls = seen.filter((s) => s.path === `/v1/admin/workspaces/${ws.id}/git:update-base`);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toMatchObject({ defaultBranch: 'main' });
    const [audit] = await q<{ data: Record<string, unknown> }>("SELECT data FROM audit.events WHERE action = 'workspace.base_updated' AND subject_id = $1", [ws.id]);
    expect(audit?.data).toMatchObject({ taskId: task.id, baseSha: 'c'.repeat(40), headSha: 'd'.repeat(40) });
    expect((await implementationRuns(task.id)).map((r) => r.status)).toEqual(['NEEDS_HUMAN', 'QUEUED']);
  });

  it('a conflicting update still unblocks; the conflict is recorded for the developer to see (IN-144)', async () => {
    const { task } = await readyWorkspaceTask();
    const [run] = await implementationRuns(task.id);
    await finish(run!.id, await claim(t, run!.id), 'needs_human');
    const blocked = await taskRow(task.id);
    const ws = await workspaceOf(task.id);
    updateAnswer = { updated: false, conflict: true, conflicts: ['README.md'], baseSha: BASE, headSha: H };
    const owner = await login(t);
    const res = await owner.agent.post(`/api/v1/tasks/${task.id}/transitions`).set('x-csrf-token', owner.csrf).set('If-Match', `"${blocked.version}"`).send({ to: 'IN_PROGRESS' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [audit] = await q<{ data: Record<string, unknown> }>("SELECT data FROM audit.events WHERE action = 'workspace.base_update_conflict' AND subject_id = $1", [ws.id]);
    expect(audit?.data).toMatchObject({ taskId: task.id, conflicts: ['README.md'] });
    expect((await taskRow(task.id)).status).toBe('IN_PROGRESS');
  });

  it('a developer agent disabled after assignment → no run, workflow.activation_skipped audit', async () => {
    const registry = t.app.get(AgentRegistryService);
    const task = await assignedTask();
    await registry.setEnabled('backend-developer', false, po);
    try {
      await relay(); // the workspace becomes READY: activation is attempted
      expect((await workspaceOf(task.id)).status).toBe('READY');
      expect(await implementationRuns(task.id)).toHaveLength(0);
      const [audit] = await q<{ data: Record<string, unknown> }>("SELECT data FROM audit.events WHERE action = 'workflow.activation_skipped' ORDER BY seq DESC LIMIT 1");
      expect(audit?.data).toMatchObject({ agentKey: 'backend-developer', purpose: 'implementation' });
    } finally {
      await registry.setEnabled('backend-developer', true, po);
    }
  });
});

describe('sandbox dispatch gate (IN-58)', () => {
  const claimRaw = (runId: string) =>
    t.http.post(`/internal/v1/runs/${runId}/claim`).set(bearer(t.config.serviceTokens.agentRuntime)).send({ workerId: 'sim', runtimeVersion: '0.1.0' });
  const runStatus = async (id: string) => (await q<{ status: string }>('SELECT status FROM agent_runs WHERE id = $1', [id]))[0]!.status;

  it('test_claim_gated_on_docker', async () => {
    // Docker down: 409 SANDBOX_UNAVAILABLE, still QUEUED, re-dispatched ≥ 15 s later, one run.deferred audit row.
    await executorHeartbeat('down');
    const { task } = await readyWorkspaceTask();
    const [run] = await implementationRuns(task.id);
    for (let i = 0; i < 2; i++) {
      const res = await claimRaw(run!.id);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'RUN_NOT_CLAIMABLE', reason: 'SANDBOX_UNAVAILABLE' });
    }
    expect(await runStatus(run!.id)).toBe('QUEUED');
    const gated = await q<{ ahead_ms: number }>(
      "SELECT extract(epoch FROM (available_at - created_at)) * 1000 AS ahead_ms FROM outbox_events WHERE type = 'run.dispatch' AND payload->>'idempotencyKey' LIKE $1",
      [`${run!.id}:gate:%`]);
    expect(gated.length).toBeGreaterThanOrEqual(1);
    expect(Number(gated[0]!.ahead_ms)).toBeGreaterThanOrEqual(14_900);
    expect(await q("SELECT 1 FROM audit.events WHERE action = 'run.deferred' AND subject_id = $1", [run!.id])).toHaveLength(1);

    // A heartbeat two minutes old counts as down.
    await executorHeartbeat('up', 120_000);
    expect((await claimRaw(run!.id)).status).toBe(409);

    // Docker up: the claim succeeds.
    await executorHeartbeat('up');
    expect((await claimRaw(run!.id)).status).toBe(200);
  });

  it('a run without sandbox tools is claimable with no executor heartbeat at all', async () => {
    await q('DELETE FROM worker_heartbeats WHERE kind = $1', ['executor']);
    const task = await assignedTask();
    const run = await t.app.get<Db>(DB).transaction((tx) => t.app.get(RunsService).createForWorkflow(tx, {
      agentKey: 'tech-lead', purpose: 'test', input: {}, projectId: task.projectId, taskId: task.id, idempotencyKey: `gate-tl:${++seq}`,
    }, { type: 'system', component: 'test' }));
    expect((await claimRaw(run!.id)).status).toBe(200);
  });
});
