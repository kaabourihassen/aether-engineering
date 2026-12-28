import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { assertContract } from '@aether/contracts';
import type { Actor } from '../../src/audit/audit-hash.js';
import { DB, type Db } from '../../src/database/database.module.js';
import type { TaskRow } from '../../src/database/schema.js';
import { OutboxRelay } from '../../src/outbox/outbox.relay.js';
import { ProjectsService } from '../../src/projects/projects.service.js';
import { RepositoriesService } from '../../src/repositories/repositories.service.js';
import { RunsService } from '../../src/runs/runs.service.js';
import { SchedulerService } from '../../src/scheduler/scheduler.service.js';
import { TasksService } from '../../src/tasks/tasks.service.js';
import { WorkflowHooks } from '../../src/workflow/policy-hooks.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { WorkspacesService } from '../../src/workspaces/workspaces.service.js';
import { bearer, createOwner, type Infra, OWNER, startApp, startInfra, type TestApp } from './harness.js';
import { claim, claimClaims } from './runtime-sim.js';

/** A fake executor admin API: each request is recorded and answered by the next queued reply (default 200). */
interface Seen { method: string; path: string; auth: string | undefined; body: unknown }
type Reply = (seen: Seen) => { status: number; body?: unknown };
const seen: Seen[] = [];
const replies: Reply[] = [];
let executor: Server;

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
const PROFILE = { sandboxImage: 'node', suites: { unit: { argv: ['npm', 'test'] } } };
const SHA = 'c'.repeat(40);
const ok: Reply = (s) => {
  if (s.method === 'DELETE' || s.method === 'PUT') return { status: 204 };
  const body = s.body as { workspaceId: string; branch: string };
  return { status: 200, body: { workspaceId: body.workspaceId, branch: body.branch, baseSha: SHA, hostPath: `/var/lib/aether/workspaces/${body.workspaceId}` } };
};
const problem = (status: number, detail: string): Reply => () => ({ status, body: { type: 'about:blank', title: 'Error', status, code: 'INVALID_INPUT', detail } });

beforeAll(async () => {
  executor = createServer((req, res) => {
    void readBody(req).then((body) => {
      const s: Seen = { method: req.method!, path: req.url!, auth: req.headers.authorization, body };
      seen.push(s);
      const reply = (replies.shift() ?? ok)(s);
      res.writeHead(reply.status, { 'content-type': reply.status < 300 ? 'application/json' : 'application/problem+json' });
      res.end(reply.body === undefined ? undefined : JSON.stringify(reply.body));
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
  replies.length = 0;
});

async function assignedTask(): Promise<TaskRow> {
  const projects = t.app.get(ProjectsService);
  const projectId = (await projects.create({ key: `WD${++seq}`, name: `Dispatch ${seq}` }, po)).id;
  const repo = await t.app.get(RepositoriesService).connect(projectId, {
    fullName: `acme/wd${seq}`, defaultBranch: 'main', enabled: true, cloneUrl: 'file:///var/lib/aether/sources/hello-node.git', executionProfile: PROFILE,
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
const workspaceOf = async (taskId: string) =>
  (await q<{ id: string; status: string; base_sha: string; error: string | null }>('SELECT * FROM workspaces WHERE task_id = $1', [taskId]))[0]!;
/** Makes every pending outbox row due now (the relay backs failed rows off by seconds). */
const dueNow = () => q('UPDATE outbox_events SET available_at = now() WHERE dispatched_at IS NULL');
const provisionCalls = () => seen.filter((s) => s.method === 'POST' && s.path === '/v1/admin/workspaces');

describe('workspace provisioning dispatch (IN-47)', () => {
  it("marks the workspace READY with the executor's base SHA", async () => {
    const task = await assignedTask();
    await relay();
    const [call] = provisionCalls();
    expect(call?.auth).toBe(bearer(t.config.serviceTokens.executor).Authorization);
    const req = assertContract('WorkspaceProvisionRequest', call!.body);
    const ws = await workspaceOf(task.id);
    expect(req).toMatchObject({ workspaceId: ws.id, baseRef: 'main', mode: 'write', cloneUrl: 'file:///var/lib/aether/sources/hello-node.git' });
    expect(req.executionProfile).toEqual(PROFILE);
    expect(req.taskKey).toBe(task.key); // M3c: the commit trailer Aether-Task
    expect(ws).toMatchObject({ status: 'READY', base_sha: SHA, error: null });
  });

  it('marks ERROR on a 4xx and does not retry', async () => {
    const task = await assignedTask();
    replies.push(problem(400, 'base ref main not found'));
    await relay();
    await dueNow();
    await relay();
    expect(provisionCalls()).toHaveLength(1);
    expect(await workspaceOf(task.id)).toMatchObject({ status: 'ERROR', error: 'base ref main not found' });
  });

  it('retries on 5xx until the executor answers', async () => {
    const task = await assignedTask();
    replies.push(problem(503, 'busy'));
    await relay();
    expect((await workspaceOf(task.id)).status).toBe('PROVISIONING');
    await dueNow();
    await relay();
    expect(provisionCalls()).toHaveLength(2);
    expect((await workspaceOf(task.id)).status).toBe('READY');
  });

  it('tears down and marks DELETED, also when the executor no longer knows the workspace', async () => {
    for (const status of [204, 404]) {
      const task = await assignedTask();
      await relay();
      const ws = await workspaceOf(task.id);
      await t.app.get(WorkflowService).transition({ taskId: task.id, to: 'CANCELLED', actor: po, expectedVersion: task.version });
      replies.push(status === 404 ? problem(404, 'unknown workspace') : () => ({ status: 204 }));
      await relay();
      expect(seen.some((s) => s.method === 'DELETE' && s.path === `/v1/admin/workspaces/${ws.id}`)).toBe(true);
      expect((await workspaceOf(task.id)).status).toBe('DELETED');
    }
  });

  it('leaves the workspace PROVISIONING on 202, and a later reconcile tick marks it READY (I-4a)', async () => {
    const task = await assignedTask();
    replies.push((s) => ({ status: 202, body: { workspaceId: (s.body as { workspaceId: string }).workspaceId, status: 'PROVISIONING' } }));
    await relay();
    expect((await workspaceOf(task.id)).status).toBe('PROVISIONING');
    expect(await q(`SELECT 1 FROM outbox_events WHERE type = 'workspace.provision' AND dispatched_at IS NULL AND payload->>'taskId' = $1`, [task.id])).toHaveLength(0);
    replies.push((s) => ({ status: 202, body: { workspaceId: (s.body as { workspaceId: string }).workspaceId, status: 'PROVISIONING' } }));
    await t.app.get(WorkspacesService).reconcileProvisioning();
    expect((await workspaceOf(task.id)).status).toBe('PROVISIONING');
    await t.app.get(WorkspacesService).reconcileProvisioning();
    expect(await workspaceOf(task.id)).toMatchObject({ status: 'READY', base_sha: SHA });
    expect(provisionCalls().length).toBeGreaterThanOrEqual(3);
  });

  it('tears down the workspace of a REJECTED task (doc 11 §3)', async () => {
    const task = await assignedTask();
    await relay();
    await t.app.get<Db>(DB).transaction(async (tx) => {
      await t.app.get(WorkflowHooks).taskTransitioned(tx, { ...task, status: 'REJECTED' }, 'IN_REVIEW');
    });
    expect((await workspaceOf(task.id)).status).toBe('TEARING_DOWN');
    await t.app.get(WorkspacesService).teardown(task.id);
    expect((await workspaceOf(task.id)).status).toBe('DELETED');
  });

  it('never provisions a workspace whose task was cancelled before the effect ran', async () => {
    const task = await assignedTask();
    await t.app.get(WorkflowService).transition({ taskId: task.id, to: 'CANCELLED', actor: po, expectedVersion: task.version });
    await relay();
    expect(provisionCalls()).toHaveLength(0);
    expect((await workspaceOf(task.id)).status).toBe('DELETED');
  });
});

describe('reconciliation with the executor (doc 11 §9)', () => {
  const executorAuth = () => bearer(t.config.serviceTokens.executor);
  const report = (body: Record<string, unknown>) =>
    t.http.post('/internal/v1/workspaces/reconciliation').set(executorAuth()).send({
      workerId: 'executor-rec', startup: false, containersRemoved: 0, missing: [], orphans: [], ...body,
    });

  it('lists the workspace states to the executor only', async () => {
    const task = await assignedTask();
    await relay();
    const ws = await workspaceOf(task.id);
    const resp = await t.http.get('/internal/v1/workspaces').set(executorAuth());
    expect(resp.status).toBe(200);
    expect(assertContract('WorkspaceStateList', resp.body).items).toContainEqual({ workspaceId: ws.id, status: 'READY' });
    expect([401, 403]).toContain((await t.http.get('/internal/v1/workspaces').set(bearer(t.config.serviceTokens.agentRuntime))).status);
    await t.app.get(WorkflowService).transition({ taskId: task.id, to: 'CANCELLED', actor: po, expectedVersion: task.version });
    await relay();
    const after = await t.http.get('/internal/v1/workspaces').set(executorAuth());
    expect(after.body.items.map((i: { workspaceId: string }) => i.workspaceId)).not.toContain(ws.id); // DELETED
  });

  it('re-provisions a READY workspace the executor reports missing', async () => {
    const task = await assignedTask();
    await relay();
    const ws = await workspaceOf(task.id);
    expect((await report({ missing: [ws.id] })).status).toBe(204);
    expect((await workspaceOf(task.id)).status).toBe('PROVISIONING');
    await t.app.get(WorkspacesService).reconcileProvisioning();
    expect((await workspaceOf(task.id)).status).toBe('READY');
  });

  it('audits a non-empty or startup report, and refuses a malformed one', async () => {
    const workerId = `executor-rec-${++seq}`;
    const events = () => q<{ action: string; data: Record<string, unknown> }>(
      `SELECT action, data FROM audit.events WHERE subject_type = 'executor' AND subject_id = $1 ORDER BY seq`, [workerId]);
    expect((await report({ workerId })).status).toBe(204);
    expect(await events()).toHaveLength(0); // a quiet periodic pass leaves no trace
    const orphan = { workspaceId: '0193f2c1-7b2a-7cc0-8f00-0000000000e9', branch: 'aether/x', unpushedCommits: 2, dirty: false, action: 'kept' };
    expect((await report({ workerId, startup: true, containersRemoved: 3, orphans: [orphan] })).status).toBe(204);
    const [ev] = await events();
    expect(ev).toMatchObject({ action: 'workspace.reconciled', data: { startup: true, containersRemoved: 3, orphans: [orphan] } });
    expect((await report({ workerId, orphans: [{ ...orphan, action: 'deleted' }] })).status).toBe(422);
  });
});

describe('capability claims and revocations (IN-48)', () => {
  it('puts wsp and repo in the capability token of a run on a task with a READY workspace', async () => {
    const task = await assignedTask();
    await relay();
    const ws = await workspaceOf(task.id);
    const run = await t.app.get<Db>(DB).transaction((tx) =>
      t.app.get(RunsService).createForWorkflow(tx, {
        agentKey: 'echo', purpose: 'test', input: {}, projectId: task.projectId, taskId: task.id, idempotencyKey: `wd-run:${task.id}`,
      }, { type: 'system', component: 'test' }));
    const claims = claimClaims(await claim(t, run!.id));
    expect(claims).toMatchObject({ wsp: ws.id, repo: task.repositoryId, tsk: task.id });
  });

  it('lists revocations after a cursor', async () => {
    const projectId = (await q<{ id: string }>('SELECT id FROM projects LIMIT 1'))[0]!.id;
    const run = await t.app.get<Db>(DB).transaction((tx) =>
      t.app.get(RunsService).createForWorkflow(tx, {
        agentKey: 'echo', purpose: 'test', input: {}, projectId, idempotencyKey: `revoke:${++seq}`,
      }, { type: 'system', component: 'test' }));
    const executorAuth = bearer(t.config.serviceTokens.executor);
    expect((await t.http.get('/internal/v1/revocations')).status).toBe(401);
    expect((await t.http.get('/internal/v1/revocations').set(bearer(t.config.serviceTokens.agentRuntime))).status).toBe(401); // the guard answers 401 to a token outside the route's services

    const before = await t.http.get('/internal/v1/revocations').set(executorAuth);
    expect(before.status).toBe(200);
    expect(before.body.items.map((i: { runId: string }) => i.runId)).not.toContain(run!.id);

    await t.app.get(RunsService).cancel(run!.id, po.type === 'human' ? po.userId : '');
    const after = await t.http.get(`/internal/v1/revocations?after=${encodeURIComponent(before.body.cursor)}`).set(executorAuth);
    expect(after.body.items).toEqual([expect.objectContaining({ runId: run!.id, status: 'CANCELLED' })]);
    const next = await t.http.get(`/internal/v1/revocations?after=${encodeURIComponent(after.body.cursor)}`).set(executorAuth);
    expect(next.body.items).toEqual([]);
    expect((await t.http.get('/internal/v1/revocations?after=garbage').set(executorAuth)).status).toBe(400);
  });

  it('also revokes the tokens of paused and re-queued runs (doc 13: valid only while CLAIMED/RUNNING)', async () => {
    const projectId = (await q<{ id: string }>('SELECT id FROM projects LIMIT 1'))[0]!.id;
    const make = () => t.app.get<Db>(DB).transaction((tx) =>
      t.app.get(RunsService).createForWorkflow(tx, {
        agentKey: 'echo', purpose: 'test', input: {}, projectId, idempotencyKey: `revoke:${++seq}`,
      }, { type: 'system', component: 'test' }));
    const executorAuth = bearer(t.config.serviceTokens.executor);
    const start = (await t.http.get('/internal/v1/revocations').set(executorAuth)).body.cursor as string;
    const [paused, pausing, requeued, fresh] = [await make(), await make(), await make(), await make()];
    await claim(t, paused!.id);
    await claim(t, pausing!.id);
    await claim(t, requeued!.id);
    // State set directly: this test is about the feed's selection, not about how runs get there.
    await q(`UPDATE agent_runs SET status = 'PAUSED', updated_at = now() WHERE id = $1`, [paused!.id]);
    await q(`UPDATE agent_runs SET directive = 'pause', updated_at = now() WHERE id = $1`, [pausing!.id]);
    await q(`UPDATE agent_runs SET status = 'QUEUED', updated_at = now() WHERE id = $1`, [requeued!.id]);
    const feed = await t.http.get(`/internal/v1/revocations?after=${encodeURIComponent(start)}`).set(executorAuth);
    const ids = feed.body.items.map((i: { runId: string }) => i.runId);
    expect(ids).toEqual(expect.arrayContaining([paused!.id, pausing!.id, requeued!.id]));
    expect(ids).not.toContain(fresh!.id); // never claimed: no token exists
  });

  it('audits the executor disk watermark once when it is crossed, and its recovery (doc 11 §9)', async () => {
    const workerId = `executor-disk-${++seq}`;
    const beat = (diskUsedPct: number) =>
      t.http.post('/internal/v1/workers/heartbeat').set(bearer(t.config.serviceTokens.executor)).send({
        workerId, kind: 'executor', version: '0.1.0', capacity: 4, inFlight: 0, meta: { docker: 'up', diskUsedPct },
      });
    const events = () => q<{ action: string; data: { diskUsedPct: number } }>(
      `SELECT action, data FROM audit.events WHERE subject_type = 'executor' AND subject_id = $1 ORDER BY seq`, [workerId]);
    expect((await beat(50)).status).toBe(204);
    await beat(90);
    await beat(91);
    expect((await events()).map((e) => e.action)).toEqual(['executor.disk_watermark']);
    expect((await events())[0]!.data.diskUsedPct).toBe(90);
    await beat(60);
    expect((await events()).map((e) => e.action)).toEqual(['executor.disk_watermark', 'executor.disk_recovered']);
  });
});

describe('a repository profile change reaches its live workspaces (IN-136)', () => {
  const profileCalls = () => seen.filter((s) => s.method === 'PUT' && s.path.endsWith('/execution-profile'));
  const NEW = { ...PROFILE, suites: { ...PROFILE.suites, typecheck: { argv: ['npm', 'run', 'typecheck'] } } };
  const repoVersion = async (id: string) => (await q<{ version: number }>('SELECT version FROM repositories WHERE id = $1', [id]))[0]!.version;

  it('pushes the new profile to each ready workspace of the repository, and retries an outage', async () => {
    const task = await assignedTask();
    await relay();
    const ws = await workspaceOf(task.id);
    expect(ws.status).toBe('READY');
    seen.length = 0;
    await t.app.get(RepositoriesService).update(task.repositoryId!, { executionProfile: NEW }, await repoVersion(task.repositoryId!), po);
    replies.push(problem(503, 'busy'));
    await relay();
    await dueNow();
    await relay();
    const calls = profileCalls();
    expect(calls.map((c) => c.path)).toEqual([`/v1/admin/workspaces/${ws.id}/execution-profile`, `/v1/admin/workspaces/${ws.id}/execution-profile`]);
    expect(calls[1]!.body).toEqual(NEW);
    expect(calls[1]!.auth).toBe(bearer(t.config.serviceTokens.executor).Authorization);
  });

  it('an update that leaves the profile alone pushes nothing', async () => {
    const task = await assignedTask();
    await relay();
    seen.length = 0;
    await t.app.get(RepositoriesService).update(task.repositoryId!, { sensitivePaths: ['infra/**'] }, await repoVersion(task.repositoryId!), po);
    await relay();
    expect(profileCalls()).toEqual([]);
  });
});
