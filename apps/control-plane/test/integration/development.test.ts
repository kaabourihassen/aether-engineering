import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Actor } from '../../src/audit/audit-hash.js';
import { DB, type Db } from '../../src/database/database.module.js';
import type { TaskRow } from '../../src/database/schema.js';
import { OutboxRelay } from '../../src/outbox/outbox.relay.js';
import { ProjectsService } from '../../src/projects/projects.service.js';
import { RunsService } from '../../src/runs/runs.service.js';
import { SchedulerService } from '../../src/scheduler/scheduler.service.js';
import { TasksService } from '../../src/tasks/tasks.service.js';
import { loadFacts } from '../../src/workflow/facts-loader.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { WorkspacesService } from '../../src/workspaces/workspaces.service.js';
import { createOwner, type Infra, OWNER, startApp, startInfra, type TestApp } from './harness.js';

/**
 * M3e (IN-63, IN-64): developer runs and the evidence T4/T5 are judged on. The executor is a fake: provisioning
 * answers READY and GET /v1/admin/workspaces/{id}/git answers whatever `gitState` holds.
 */
interface Seen { method: string; path: string; body: unknown }
const seen: Seen[] = [];
const gitState: Record<string, { headSha: string; ahead: number; dirty: boolean } | 'down'> = {};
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
  const repo = await projects.registerRepository(projectId, {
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
