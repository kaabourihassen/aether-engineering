import type { Actor } from '../../src/audit/audit-hash.js';
import type { TaskRow } from '../../src/database/schema.js';
import { OutboxRelay } from '../../src/outbox/outbox.relay.js';
import { ProjectsService } from '../../src/projects/projects.service.js';
import { RepositoriesService } from '../../src/repositories/repositories.service.js';
import { SchedulerService } from '../../src/scheduler/scheduler.service.js';
import { TasksService } from '../../src/tasks/tasks.service.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { createOwner, type Infra, OWNER, startApp, startInfra, type TestApp } from './harness.js';

let infra: Infra;
let t: TestApp;
let scheduler: SchedulerService;
let po: Actor;
let seq = 0;
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await infra.ownerPool.query(text, params)).rows as T[];

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
  po = { type: 'human', userId: (await q<{ id: string }>('SELECT id FROM users WHERE email = $1', [OWNER.email]))[0]!.id };
  scheduler = t.app.get(SchedulerService);
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

async function project(): Promise<{ projectId: string; repoId: string }> {
  const projects = t.app.get(ProjectsService);
  const projectId = (await projects.create({ key: `SC${++seq}`, name: `Scheduler ${seq}` }, po)).id;
  const repoId = (await t.app.get(RepositoriesService).connect(projectId, { fullName: `acme/sc${seq}`, defaultBranch: 'main', enabled: true }, po)).id;
  return { projectId, repoId };
}

/** A READY task reached through the real transitions (T1 by the platform, T2 by the PO). */
async function readyTask(p: { projectId: string; repoId: string }, requiredRole = 'backend', priority: 'P0' | 'P1' | 'P2' = 'P2'): Promise<TaskRow> {
  const task = await t.app.get(TasksService).create(p.projectId, {
    kind: 'task', title: `Task ${requiredRole} ${priority}`, requiredRole: requiredRole as 'backend', repositoryId: p.repoId, priority, criteria: [{ ref: 'AC1', text: 'works' }],
  }, po);
  const workflow = t.app.get(WorkflowService);
  await workflow.transition({ taskId: task.id, to: 'PLANNING', actor: { type: 'system', component: 'test' }, expectedVersion: 0 });
  return (await workflow.transition({ taskId: task.id, to: 'READY', actor: po, expectedVersion: 1 })).task;
}

const statusOf = async (id: string) => (await q<{ status: string }>('SELECT status FROM tasks WHERE id = $1', [id]))[0]!.status;
const authorOf = async (id: string) =>
  (await q<{ key: string }>('SELECT a.key FROM assignments s JOIN agents a ON a.id = s.agent_id WHERE s.task_id = $1 AND s.role = $2 AND s.active', [id, 'author']))[0]?.key ?? null;

describe('scheduler (T3, IN-36)', () => {
  it('assigns a READY task to the developer agent for its role and moves it to ASSIGNED', async () => {
    const p = await project();
    const task = await readyTask(p);
    const { assigned } = await scheduler.tick();
    expect(assigned).toContainEqual({ taskId: task.id, agentKey: 'backend-developer' });
    expect(await statusOf(task.id)).toBe('ASSIGNED');
    expect(await authorOf(task.id)).toBe('backend-developer');
    const [transition] = await q('SELECT from_status, to_status, actor FROM task_transitions WHERE task_id = $1 ORDER BY occurred_at DESC LIMIT 1', [task.id]);
    expect(transition).toMatchObject({ from_status: 'READY', to_status: 'ASSIGNED', actor: { type: 'system', component: 'scheduler' } });
  });

  it('respects max_per_project, priority order, roles, paused projects and disabled agents (Review Focus 5)', async () => {
    const p = await project();
    const old = await readyTask(p, 'backend', 'P2');
    const urgent = await readyTask(p, 'backend', 'P0');
    const third = await readyTask(p, 'backend', 'P1');
    const ui = await readyTask(p, 'frontend', 'P2');
    // backend-developer has concurrency.max_per_project = 2: the P0, then the P1, are assigned; the older P2 waits.
    await scheduler.tick();
    expect([await statusOf(urgent.id), await statusOf(third.id), await statusOf(old.id)]).toEqual(['ASSIGNED', 'ASSIGNED', 'READY']);
    expect(await authorOf(ui.id)).toBe('frontend-developer');

    const paused = await project();
    const idle = await readyTask(paused);
    await q(`UPDATE projects SET status = 'paused' WHERE id = $1`, [paused.projectId]);
    await q(`UPDATE agents SET enabled = false WHERE key = 'ai-engineer'`);
    const aiProject = await project();
    const ai = await readyTask(aiProject, 'ai');
    try {
      await scheduler.tick();
      expect(await statusOf(idle.id)).toBe('READY');
      expect(await statusOf(ai.id)).toBe('READY');
    } finally {
      await q(`UPDATE agents SET enabled = true WHERE key = 'ai-engineer'`);
    }
  });

  it('two concurrent ticks assign each task once', async () => {
    const p = await project();
    const a = await readyTask(p);
    const b = await readyTask(p);
    const [x, y] = await Promise.all([scheduler.tick(), scheduler.tick()]);
    const ids = [...x.assigned, ...y.assigned].map((r) => r.taskId).filter((id) => id === a.id || id === b.id);
    expect(ids.sort()).toEqual([a.id, b.id].sort());
    const n = await q<{ n: number }>('SELECT count(*)::int AS n FROM assignments WHERE task_id = ANY($1::uuid[])', [[a.id, b.id]]);
    expect(n[0]!.n).toBe(2);
  });

  it('the scheduler.notify effect of T2 triggers a tick through the outbox', async () => {
    const p = await project();
    const task = await readyTask(p, 'devops');
    expect(await statusOf(task.id)).toBe('READY');
    await t.app.get(OutboxRelay).tick();
    expect(await statusOf(task.id)).toBe('ASSIGNED');
    expect(await authorOf(task.id)).toBe('devops-engineer');
  });
});
