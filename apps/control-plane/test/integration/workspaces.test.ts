import { BRANCH_PATTERN } from '../../src/workspaces/branch.js';
import type TestAgent from 'supertest/lib/agent.js';
import type { Actor } from '../../src/audit/audit-hash.js';
import { DB, type Db } from '../../src/database/database.module.js';
import type { TaskRow } from '../../src/database/schema.js';
import { ProjectsService } from '../../src/projects/projects.service.js';
import { RepositoriesService } from '../../src/repositories/repositories.service.js';
import { SchedulerService } from '../../src/scheduler/scheduler.service.js';
import { TasksService } from '../../src/tasks/tasks.service.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { WorkspacesService } from '../../src/workspaces/workspaces.service.js';
import { createOwner, type Infra, login, OWNER, startApp, startInfra, type TestApp } from './harness.js';

let infra: Infra;
let t: TestApp;
let agent: TestAgent;
let csrf: string;
let po: Actor;
let seq = 0;
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await infra.ownerPool.query(text, params)).rows as T[];

const PROFILE = { sandboxImage: 'node', install: { argv: ['npm', 'ci'] }, suites: { unit: { argv: ['npm', 'test'] } } };
const SOURCE = 'file:///var/lib/aether/sources/hello-node.git';

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
  ({ agent, csrf } = await login(t));
  po = { type: 'human', userId: (await q<{ id: string }>('SELECT id FROM users WHERE email = $1', [OWNER.email]))[0]!.id };
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

const post = (path: string, body: object = {}) => agent.post(path).set('x-csrf-token', csrf).send(body);

async function project(cloneUrl: string | null = SOURCE): Promise<{ projectId: string; repoId: string; key: string }> {
  const projects = t.app.get(ProjectsService);
  const key = `WS${++seq}`;
  const projectId = (await projects.create({ key, name: `Workspaces ${seq}` }, po)).id;
  const repo = await t.app.get(RepositoriesService).connect(
    projectId,
    { fullName: `acme/ws${seq}`, defaultBranch: 'main', enabled: true, ...(cloneUrl ? { cloneUrl, executionProfile: PROFILE } : {}) },
    po,
  );
  return { projectId, repoId: repo.id, key };
}

async function assignedTask(p: { projectId: string; repoId: string }): Promise<TaskRow> {
  const task = await t.app.get(TasksService).create(p.projectId, {
    kind: 'task', title: 'Build it', requiredRole: 'backend', repositoryId: p.repoId, criteria: [{ ref: 'AC1', text: 'works' }],
  }, po);
  const workflow = t.app.get(WorkflowService);
  await workflow.transition({ taskId: task.id, to: 'PLANNING', actor: { type: 'system', component: 'test' }, expectedVersion: 0 });
  await workflow.transition({ taskId: task.id, to: 'READY', actor: po, expectedVersion: 1 });
  await t.app.get(SchedulerService).tick();
  return (await t.app.get(TasksService).get(task.id)).task;
}

const workspacesOf = (taskId: string) =>
  q<{ id: string; status: string; branch: string; mode: string; sandbox_image: string; host_path: string; base_sha: string }>(
    'SELECT * FROM workspaces WHERE task_id = $1', [taskId]);

describe('repository source (IN-44)', () => {
  it('registers a repository with a file:// source under /var/lib/aether/sources', async () => {
    const p = await post('/api/v1/projects', { key: 'SRC', name: 'Sources' });
    const url = `/api/v1/projects/${p.body.id}/repositories`;
    const ok = await post(url, { fullName: 'acme/src', defaultBranch: 'main', cloneUrl: SOURCE, executionProfile: PROFILE });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toMatchObject({ cloneUrl: SOURCE, executionProfile: PROFILE });
    expect((await post(url, { fullName: 'acme/https', defaultBranch: 'main', cloneUrl: 'https://github.com/acme/https.git', executionProfile: PROFILE })).status).toBe(201);

    for (const cloneUrl of ['file:///etc/passwd', 'file:///var/lib/aether/sources/../mirrors/x.git', 'ssh://git@github.com/acme/x.git', 'http://example.com/x.git']) {
      const bad = await post(url, { fullName: 'acme/bad', defaultBranch: 'main', cloneUrl, executionProfile: PROFILE });
      expect(bad.status, cloneUrl).toBe(400);
      expect(bad.body.errors[0].path).toBe('cloneUrl');
    }
    const badProfile = await post(url, { fullName: 'acme/bad', defaultBranch: 'main', cloneUrl: SOURCE, executionProfile: { ...PROFILE, sandboxImage: 'ubuntu' } });
    expect(badProfile.status).toBe(400);
    expect(badProfile.body.errors[0].path).toMatch(/^executionProfile/);
    const noProfile = await post(url, { fullName: 'acme/bad', defaultBranch: 'main', cloneUrl: SOURCE });
    expect(noProfile.status).toBe(400);
    expect(noProfile.body.errors[0].path).toBe('executionProfile');
  });
});

describe('workspace records (IN-47)', () => {
  it('creates one PROVISIONING workspace and a provision effect when a task is assigned', async () => {
    const p = await project();
    const task = await assignedTask(p);
    expect(task.status).toBe('ASSIGNED');
    const [ws, ...rest] = await workspacesOf(task.id);
    expect(rest).toHaveLength(0);
    expect(ws).toMatchObject({ status: 'PROVISIONING', mode: 'write', sandbox_image: 'node', base_sha: '' });
    expect(ws!.branch).toMatch(BRANCH_PATTERN); // IN-77
    expect(ws!.branch.startsWith(`feature/${task.key}-`)).toBe(true);
    expect(ws!.host_path).toBe(`/var/lib/aether/workspaces/${ws!.id}`);
    const effects = await q<{ payload: { taskId: string } }>(
      `SELECT payload FROM outbox_events WHERE destination = 'workflow:workspace.provision' AND payload->>'taskId' = $1`, [task.id]);
    expect(effects).toHaveLength(1);
  });

  it('creates no workspace for a repository without a source', async () => {
    const task = await assignedTask(await project(null));
    expect(task.status).toBe('ASSIGNED');
    expect(await workspacesOf(task.id)).toHaveLength(0);
  });

  it('is idempotent: provisioning again reuses the workspace', async () => {
    const task = await assignedTask(await project());
    const [first] = await workspacesOf(task.id);
    const again = await t.app.get<Db>(DB).transaction((tx) => t.app.get(WorkspacesService).requestProvision(tx, task));
    expect(again?.id).toBe(first!.id);
    expect(await workspacesOf(task.id)).toHaveLength(1);
  });

  it('requests teardown when the task is cancelled', async () => {
    const task = await assignedTask(await project());
    await t.app.get(WorkflowService).transition({ taskId: task.id, to: 'CANCELLED', actor: po, expectedVersion: task.version });
    const [ws] = await workspacesOf(task.id);
    expect(ws!.status).toBe('TEARING_DOWN');
    const effects = await q(`SELECT id FROM outbox_events WHERE destination = 'workflow:workspace.teardown' AND payload->>'taskId' = $1`, [task.id]);
    expect(effects).toHaveLength(1);
  });

  it('shows the workspace on the task detail', async () => {
    const task = await assignedTask(await project());
    const [ws] = await workspacesOf(task.id);
    const res = await agent.get(`/api/v1/tasks/${task.id}`);
    expect(res.status).toBe(200);
    expect(res.body.workspace).toEqual({ id: ws!.id, status: 'PROVISIONING', branch: ws!.branch, baseSha: null, error: null });

    const none = await assignedTask(await project(null));
    expect((await agent.get(`/api/v1/tasks/${none.id}`)).body.workspace).toBeNull();
  });
});
