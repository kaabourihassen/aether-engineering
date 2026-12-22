import type { Actor } from '../../src/audit/audit-hash.js';
import { AssignmentsService } from '../../src/agents/assignments.service.js';
import { ProblemException } from '../../src/common/problem.js';
import type { TaskRow } from '../../src/database/schema.js';
import { ProjectsService } from '../../src/projects/projects.service.js';
import { RepositoriesService } from '../../src/repositories/repositories.service.js';
import { TasksService } from '../../src/tasks/tasks.service.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { createOwner, type Infra, OWNER, startApp, startInfra, type TestApp } from './harness.js';

let infra: Infra;
let t: TestApp;
let assignments: AssignmentsService;
let workflow: WorkflowService;
let tasksSvc: TasksService;
let po: Actor;
let projectId: string;
let repoId: string;
const sys: Actor = { type: 'system', component: 'scheduler' };
const beDev: Actor = { type: 'agent', agent: 'backend-developer', runId: '0193f2c1-7b2a-7cc0-8f00-0000000000bb' };

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
  const { rows } = await infra.ownerPool.query('SELECT id FROM users WHERE email = $1', [OWNER.email]);
  po = { type: 'human', userId: rows[0].id };
  assignments = t.app.get(AssignmentsService);
  workflow = t.app.get(WorkflowService);
  tasksSvc = t.app.get(TasksService);
  const projects = t.app.get(ProjectsService);
  projectId = (await projects.create({ key: 'AS', name: 'Assignments' }, po)).id;
  repoId = (await t.app.get(RepositoriesService).connect(projectId, { fullName: 'acme/as', defaultBranch: 'main', enabled: true }, po)).id;
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

async function readyTask(requiredRole = 'backend'): Promise<TaskRow> {
  const task = await tasksSvc.create(projectId, {
    kind: 'task', title: 'Implement login', requiredRole: requiredRole as 'backend', repositoryId: repoId, criteria: [{ ref: 'AC1', text: 'user can log in' }],
  }, po);
  await infra.ownerPool.query(`UPDATE tasks SET status = 'READY' WHERE id = $1`, [task.id]);
  return { ...task, status: 'READY' };
}

async function rejection(p: Promise<unknown>): Promise<ProblemException> {
  const err = await p.then(() => undefined, (e: unknown) => e);
  expect(err).toBeInstanceOf(ProblemException);
  return err as ProblemException;
}

describe('assignments (IN-14)', () => {
  it('without an author, READY → ASSIGNED fails its hasAuthor guard; with one it passes', async () => {
    const task = await readyTask();
    const before = await rejection(workflow.transition({ taskId: task.id, to: 'ASSIGNED', actor: sys, expectedVersion: task.version }));
    expect(before.code).toBe('GUARD_FAILED');
    const row = await assignments.assign(task.id, 'backend-developer', 'author', sys);
    expect(row).toMatchObject({ taskId: task.id, role: 'author', active: true });
    expect((await assignments.active(task.id)).map((a) => a.role)).toEqual(['author']);
    const r = await workflow.transition({ taskId: task.id, to: 'ASSIGNED', actor: sys, expectedVersion: task.version });
    expect(r.task.status).toBe('ASSIGNED');
    const { rows } = await infra.ownerPool.query(`SELECT count(*)::int AS n FROM audit.events WHERE action = 'task.assigned' AND subject_id = $1`, [task.id]);
    expect(rows[0].n).toBe(1);
  });

  it('an author must be a developer agent matching the task required_role', async () => {
    const task = await readyTask('backend');
    expect((await rejection(assignments.assign(task.id, 'frontend-developer', 'author', sys))).getStatus()).toBe(400);
    expect((await rejection(assignments.assign(task.id, 'code-reviewer', 'author', sys))).getStatus()).toBe(400);
    expect((await rejection(assignments.assign(task.id, 'nobody', 'author', sys))).getStatus()).toBe(404);
  });

  it('a second active author is refused with 409 ALREADY_EXISTS; after release a new author can be assigned', async () => {
    const task = await readyTask();
    await assignments.assign(task.id, 'backend-developer', 'author', sys);
    const dup = await rejection(assignments.assign(task.id, 'backend-developer', 'author', sys));
    expect(dup.getStatus()).toBe(409);
    expect(dup.code).toBe('ALREADY_EXISTS');
    await assignments.release(task.id, 'author', sys);
    expect(await assignments.active(task.id)).toEqual([]);
    await assignments.assign(task.id, 'backend-developer', 'author', sys);
  });

  it('a disabled agent cannot be assigned (409 POLICY_DENIED)', async () => {
    const task = await readyTask('devops');
    await infra.ownerPool.query(`UPDATE agents SET enabled = false WHERE key = 'devops-engineer'`);
    try {
      const err = await rejection(assignments.assign(task.id, 'devops-engineer', 'author', sys));
      expect(err.getStatus()).toBe(409);
      expect(err.code).toBe('POLICY_DENIED');
    } finally {
      await infra.ownerPool.query(`UPDATE agents SET enabled = true WHERE key = 'devops-engineer'`);
    }
  });

  it('a non-task (story) cannot get an author', async () => {
    const story = await tasksSvc.create(projectId, { kind: 'story', title: 'Login story' }, po);
    expect((await rejection(assignments.assign(story.id, 'backend-developer', 'author', sys))).getStatus()).toBe(400);
  });

  it('a developer agent is classed DEV only on the task it is the author of', async () => {
    const mine = await readyTask();
    const other = await readyTask();
    await assignments.assign(mine.id, 'backend-developer', 'author', sys);
    for (const id of [mine.id, other.id]) await infra.ownerPool.query(`UPDATE tasks SET status = 'IN_PROGRESS' WHERE id = $1`, [id]);
    // Evidence is null in M2 (IN-13): on its own task the actor is accepted and the evidence guard refuses.
    const own = await rejection(workflow.transition({ taskId: mine.id, to: 'IMPLEMENTATION_COMPLETE', actor: beDev, expectedVersion: mine.version }));
    expect(own.code).toBe('GUARD_FAILED');
    const foreign = await rejection(workflow.transition({ taskId: other.id, to: 'IMPLEMENTATION_COMPLETE', actor: beDev, expectedVersion: other.version }));
    expect(foreign.code).toBe('ACTOR_NOT_PERMITTED');
  });
});
