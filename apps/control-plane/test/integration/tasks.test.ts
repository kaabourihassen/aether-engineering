import type { Actor } from '../../src/audit/audit-hash.js';
import { ProblemException } from '../../src/common/problem.js';
import { ProjectsService, RequirementsService } from '../../src/projects/projects.service.js';
import { RepositoriesService } from '../../src/repositories/repositories.service.js';
import { TasksService } from '../../src/tasks/tasks.service.js';
import { createOwner, type Infra, OWNER, startApp, startInfra, type TestApp } from './harness.js';

let infra: Infra;
let t: TestApp;
let projects: ProjectsService;
let requirements: RequirementsService;
let tasks: TasksService;
let po: Actor;

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
  const { rows } = await infra.ownerPool.query('SELECT id FROM users WHERE email = $1', [OWNER.email]);
  po = { type: 'human', userId: rows[0].id };
  projects = t.app.get(ProjectsService);
  requirements = t.app.get(RequirementsService);
  tasks = t.app.get(TasksService);
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

/** Asserts a promise rejects with a ProblemException of the given status (and code, if given). */
async function rejectsWith(p: Promise<unknown>, status: number, code?: string) {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err, 'expected a rejection').toBeInstanceOf(ProblemException);
  expect((err as ProblemException).getStatus()).toBe(status);
  if (code) expect((err as ProblemException).code).toBe(code);
}

async function auditCount(action: string): Promise<number> {
  const { rows } = await infra.ownerPool.query('SELECT count(*)::int AS n FROM audit.events WHERE action = $1', [action]);
  return rows[0].n;
}

describe('projects', () => {
  it('validates the project key and rejects duplicates', async () => {
    await rejectsWith(projects.create({ key: 'ae', name: 'x' }, po), 400, 'VALIDATION_FAILED');
    await rejectsWith(projects.create({ key: 'A', name: 'x' }, po), 400);
    const p = await projects.create({ key: 'AE', name: 'Aether' }, po);
    expect(p).toMatchObject({ key: 'AE', status: 'active', taskSeq: 0, version: 0 });
    await rejectsWith(projects.create({ key: 'AE', name: 'again' }, po), 409);
    await rejectsWith(projects.get('0193f2c1-7b2a-7cc0-8f00-000000000099'), 404);
    expect(await auditCount('project.created')).toBe(1);
  });

  it('registers a repository by hand (IN-12) and numbers requirement revisions', async () => {
    const p = await projects.create({ key: 'REPO', name: 'Repo project' }, po);
    const repo = await t.app.get(RepositoriesService).connect(p.id, { fullName: 'acme/api', defaultBranch: 'main', enabled: true }, po);
    expect(repo).toMatchObject({ projectId: p.id, fullName: 'acme/api', enabled: true, installationId: null });
    const r1 = await requirements.createDraft(p.id, { title: 'v1', bodyMd: '# Req' }, po);
    const r2 = await requirements.createDraft(p.id, { title: 'v2', bodyMd: '# Req 2' }, po);
    expect([r1.revision, r2.revision, r2.status]).toEqual([1, 2, 'draft']);
  });
});

describe('tasks', () => {
  it('assigns sequential keys under 20 concurrent creates', async () => {
    const p = await projects.create({ key: 'SEQ', name: 'Sequence' }, po);
    const created = await Promise.all(Array.from({ length: 20 }, (_, i) => tasks.create(p.id, { kind: 'task', title: `t${i}` }, po)));
    const keys = created.map((c) => c.key).sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1]));
    expect(keys).toEqual(Array.from({ length: 20 }, (_, i) => `SEQ-${i + 1}`));
    expect((await projects.get(p.id)).taskSeq).toBe(20);
  });

  it('enforces the epic → story → task hierarchy and stores criteria', async () => {
    const p = await projects.create({ key: 'HIER', name: 'Hierarchy' }, po);
    const epic = await tasks.create(p.id, { kind: 'epic', title: 'Epic' }, po);
    const story = await tasks.create(p.id, { kind: 'story', title: 'Story', parentId: epic.id }, po);
    const task = await tasks.create(
      p.id,
      { kind: 'task', title: 'Task', parentId: story.id, type: 'feature', requiredRole: 'backend', criteria: [{ ref: 'AC1', text: 'works' }, { ref: 'AC2', text: 'is fast' }] },
      po,
    );
    await rejectsWith(tasks.create(p.id, { kind: 'task', title: 'bad', parentId: epic.id }, po), 400); // task under epic
    await rejectsWith(tasks.create(p.id, { kind: 'story', title: 'bad', parentId: task.id }, po), 400); // story under task
    await rejectsWith(tasks.create(p.id, { kind: 'epic', title: 'bad', parentId: epic.id }, po), 400); // epics are roots
    await rejectsWith(tasks.create(p.id, { kind: 'story', title: 'bad', requiredRole: 'backend' }, po), 400); // task-only field
    const detail = await tasks.get(task.id);
    expect(detail.criteria.map((c) => [c.ref, c.position])).toEqual([['AC1', 0], ['AC2', 1]]);
    expect(detail.task.createdByActor).toEqual(po);
  });

  it('rejects cross-project parents, dependencies and repositories (Review Focus 3)', async () => {
    const a = await projects.create({ key: 'PA', name: 'A' }, po);
    const b = await projects.create({ key: 'PB', name: 'B' }, po);
    const storyB = await tasks.create(b.id, { kind: 'story', title: 'B story' }, po);
    const taskB = await tasks.create(b.id, { kind: 'task', title: 'B task' }, po);
    const repoB = await t.app.get(RepositoriesService).connect(b.id, { fullName: 'acme/b', defaultBranch: 'main', enabled: true }, po);
    await rejectsWith(tasks.create(a.id, { kind: 'task', title: 'x', parentId: storyB.id }, po), 400);
    await rejectsWith(tasks.create(a.id, { kind: 'task', title: 'x', repositoryId: repoB.id }, po), 400);
    const taskA = await tasks.create(a.id, { kind: 'task', title: 'A task' }, po);
    await rejectsWith(tasks.addDependency(taskA.id, taskB.id, po), 400);
    expect((await tasks.list(a.id, {})).map((x) => x.id)).toEqual([taskA.id]); // nothing from B leaks
  });

  it('rejects self and indirect dependency cycles without writing (Review Focus 2)', async () => {
    const p = await projects.create({ key: 'DAG', name: 'DAG' }, po);
    const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((title) => tasks.create(p.id, { kind: 'task', title }, po)));
    await rejectsWith(tasks.addDependency(a!.id, a!.id, po), 409, 'DEPENDENCY_CYCLE');
    await tasks.addDependency(a!.id, b!.id, po); // A depends on B
    await tasks.addDependency(b!.id, c!.id, po); // B depends on C
    const before = await auditCount('task.dependency_added');
    await rejectsWith(tasks.addDependency(c!.id, a!.id, po), 409, 'DEPENDENCY_CYCLE'); // C → A closes the cycle
    const { rows } = await infra.ownerPool.query('SELECT count(*)::int AS n FROM task_dependencies WHERE task_id = $1', [c!.id]);
    expect(rows[0].n).toBe(0);
    expect(await auditCount('task.dependency_added')).toBe(before);
    const detail = await tasks.get(b!.id);
    expect(detail.dependsOn.map((d) => d.id)).toEqual([c!.id]);
    expect(detail.dependents.map((d) => d.id)).toEqual([a!.id]);
    await tasks.removeDependency(a!.id, b!.id, po);
    await tasks.addDependency(c!.id, a!.id, po); // no longer a cycle
  });

  it('dependencies are between tasks only (a story or epic never reaches DONE)', async () => {
    const p = await projects.create({ key: 'DEPK', name: 'Dep kinds' }, po);
    const story = await tasks.create(p.id, { kind: 'story', title: 'S' }, po);
    const task = await tasks.create(p.id, { kind: 'task', title: 'T' }, po);
    await rejectsWith(tasks.addDependency(task.id, story.id, po), 400);
    await rejectsWith(tasks.addDependency(story.id, task.id, po), 400);
  });

  it('never creates a cycle from concurrent edges (A→B, C→D with B→C, D→A existing)', async () => {
    const p = await projects.create({ key: 'RACE', name: 'Race' }, po);
    const [a, b, c, d] = await Promise.all(['A', 'B', 'C', 'D'].map((title) => tasks.create(p.id, { kind: 'task', title }, po)));
    await tasks.addDependency(b!.id, c!.id, po);
    await tasks.addDependency(d!.id, a!.id, po);
    const results = await Promise.allSettled([tasks.addDependency(a!.id, b!.id, po), tasks.addDependency(c!.id, d!.id, po)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('derives epic/story status from children', async () => {
    const p = await projects.create({ key: 'DER', name: 'Derived' }, po);
    const story = await tasks.create(p.id, { kind: 'story', title: 'S' }, po);
    const t1 = await tasks.create(p.id, { kind: 'task', title: 't1', parentId: story.id }, po);
    const t2 = await tasks.create(p.id, { kind: 'task', title: 't2', parentId: story.id }, po);
    expect(await tasks.derivedStatus(story.id)).toBe('PLANNED');
    await infra.ownerPool.query(`UPDATE tasks SET status = 'IN_PROGRESS' WHERE id = $1`, [t1.id]);
    expect(await tasks.derivedStatus(story.id)).toBe('IN_PROGRESS');
    await infra.ownerPool.query(`UPDATE tasks SET status = 'DONE' WHERE id = $1`, [t1.id]);
    await infra.ownerPool.query(`UPDATE tasks SET status = 'CANCELLED' WHERE id = $1`, [t2.id]);
    expect(await tasks.derivedStatus(story.id)).toBe('DONE');
  });

  it('filters the board and audits every create', async () => {
    const p = await projects.create({ key: 'BRD', name: 'Board' }, po);
    const before = await auditCount('task.created');
    await tasks.create(p.id, { kind: 'task', title: 'Login page', requiredRole: 'frontend' }, po);
    await tasks.create(p.id, { kind: 'task', title: 'Login API', requiredRole: 'backend' }, po);
    await tasks.create(p.id, { kind: 'story', title: 'Auth' }, po);
    expect(await auditCount('task.created')).toBe(before + 3);
    expect((await tasks.list(p.id, { kind: 'task' })).length).toBe(2);
    expect((await tasks.list(p.id, { role: 'backend' })).map((x) => x.title)).toEqual(['Login API']);
    expect((await tasks.list(p.id, { q: 'login' })).length).toBe(2);
    expect((await tasks.list(p.id, { status: 'CREATED', kind: 'story' })).map((x) => x.title)).toEqual(['Auth']);
  });
});
