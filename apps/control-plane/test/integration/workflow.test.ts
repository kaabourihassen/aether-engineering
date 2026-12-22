import type { Actor } from '../../src/audit/audit-hash.js';
import { ProblemException } from '../../src/common/problem.js';
import { newId } from '../../src/common/ids.js';
import type { TaskRow } from '../../src/database/schema.js';
import { OutboxRelay } from '../../src/outbox/outbox.relay.js';
import { OutboxService } from '../../src/outbox/outbox.service.js';
import { ProjectsService } from '../../src/projects/projects.service.js';
import { RepositoriesService } from '../../src/repositories/repositories.service.js';
import { TasksService } from '../../src/tasks/tasks.service.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { createOwner, type Infra, OWNER, startApp, startInfra, type TestApp } from './harness.js';

let infra: Infra;
let t: TestApp;
let workflow: WorkflowService;
let tasksSvc: TasksService;
let po: Actor;
let projectId: string;
let repoId: string;
const pm: Actor = { type: 'agent', agent: 'project-manager', runId: '0193f2c1-7b2a-7cc0-8f00-0000000000aa' };
const sys: Actor = { type: 'system', component: 'test' };

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
  const { rows } = await infra.ownerPool.query('SELECT id FROM users WHERE email = $1', [OWNER.email]);
  po = { type: 'human', userId: rows[0].id };
  workflow = t.app.get(WorkflowService);
  tasksSvc = t.app.get(TasksService);
  const projects = t.app.get(ProjectsService);
  projectId = (await projects.create({ key: 'WF', name: 'Workflow' }, po)).id;
  repoId = (await t.app.get(RepositoriesService).connect(projectId, { fullName: 'acme/wf', defaultBranch: 'main', enabled: true }, po)).id;
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

/** A task that satisfies every M2-reachable READY guard. */
async function readyableTask(): Promise<TaskRow> {
  return tasksSvc.create(projectId, { kind: 'task', title: 'Implement login', requiredRole: 'backend', repositoryId: repoId, criteria: [{ ref: 'AC1', text: 'user can log in' }] }, po);
}

async function rejection(p: Promise<unknown>): Promise<ProblemException> {
  const err = await p.then(() => undefined, (e: unknown) => e);
  expect(err).toBeInstanceOf(ProblemException);
  return err as ProblemException;
}

async function count(sql: string, params: unknown[]): Promise<number> {
  const { rows } = await infra.ownerPool.query(sql, params);
  return rows[0].n as number;
}
const transitionsOf = (taskId: string) => count('SELECT count(*)::int AS n FROM task_transitions WHERE task_id = $1', [taskId]);
const auditOf = (taskId: string) => count(`SELECT count(*)::int AS n FROM audit.events WHERE action = 'task.transitioned' AND subject_id = $1`, [taskId]);
const forceStatus = (id: string, status: string) => infra.ownerPool.query('UPDATE tasks SET status = $2 WHERE id = $1', [id, status]);

describe('WorkflowService.transition', () => {
  it('CREATED → PLANNING → READY writes transitions, audit rows and effects in one transaction each', async () => {
    const task = await readyableTask();
    const r1 = await workflow.transition({ taskId: task.id, to: 'PLANNING', actor: pm, expectedVersion: 0 });
    expect(r1.task).toMatchObject({ status: 'PLANNING', version: 1 });
    const r2 = await workflow.transition({ taskId: task.id, to: 'READY', actor: po, expectedVersion: 1, reason: 'ready to build' });
    expect(r2.task).toMatchObject({ status: 'READY', version: 2 });

    const history = await workflow.history(task.id);
    expect(history.map((h) => [h.fromStatus, h.toStatus, h.taskVersion])).toEqual([['CREATED', 'PLANNING', 1], ['PLANNING', 'READY', 2]]);
    expect(history[1]).toMatchObject({ actor: po, reason: 'ready to build' });
    expect(await auditOf(task.id)).toBe(2);

    const { rows } = await infra.ownerPool.query(`SELECT destination, payload FROM outbox_events WHERE payload->>'taskId' = $1`, [task.id]);
    expect(rows).toEqual([{ destination: 'workflow:scheduler.notify', payload: expect.objectContaining({ taskId: task.id, transitionId: r2.transitionId }) }]);
    // The relay dispatches the effect (M2d: the scheduler consumes scheduler.notify) instead of retrying it forever.
    await t.app.get(OutboxRelay).tick();
    const { rows: after } = await infra.ownerPool.query(
      `SELECT dispatched_at FROM outbox_events WHERE payload->>'taskId' = $1 AND destination = 'workflow:scheduler.notify'`, [task.id]);
    expect(after[0].dispatched_at).not.toBeNull();
  });

  it('missing task → 404; stale version → 412 VERSION_CONFLICT', async () => {
    expect((await rejection(workflow.transition({ taskId: newId(), to: 'PLANNING', actor: pm, expectedVersion: 0 }))).getStatus()).toBe(404);
    const task = await readyableTask();
    const err = await rejection(workflow.transition({ taskId: task.id, to: 'PLANNING', actor: pm, expectedVersion: 7 }));
    expect([err.getStatus(), err.code]).toEqual([412, 'VERSION_CONFLICT']);
    expect(await transitionsOf(task.id)).toBe(0);
  });

  it('two concurrent transitions with the same version: one wins, one gets 412 (Review Focus 1)', async () => {
    const task = await readyableTask();
    const results = await Promise.allSettled([
      workflow.transition({ taskId: task.id, to: 'PLANNING', actor: pm, expectedVersion: 0 }),
      workflow.transition({ taskId: task.id, to: 'PLANNING', actor: pm, expectedVersion: 0 }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((lost.reason as ProblemException).getStatus()).toBe(412);
    expect(await transitionsOf(task.id)).toBe(1);
  });

  it('a failure mid-transaction leaves no transition, no audit row and the task unchanged (M2 AC 3)', async () => {
    const task = await readyableTask();
    await workflow.transition({ taskId: task.id, to: 'PLANNING', actor: pm, expectedVersion: 0 });
    const auditBefore = await count('SELECT count(*)::int AS n FROM audit.events', []);
    const spy = vi.spyOn(t.app.get(OutboxService), 'enqueue').mockRejectedValueOnce(new Error('simulated outbox failure'));
    try {
      await expect(workflow.transition({ taskId: task.id, to: 'READY', actor: po, expectedVersion: 1 })).rejects.toThrow('simulated outbox failure');
    } finally {
      spy.mockRestore();
    }
    const { rows } = await infra.ownerPool.query('SELECT status, version FROM tasks WHERE id = $1', [task.id]);
    expect(rows[0]).toEqual({ status: 'PLANNING', version: 1 });
    expect(await transitionsOf(task.id)).toBe(1);
    expect(await count('SELECT count(*)::int AS n FROM audit.events', [])).toBe(auditBefore);
  });

  it('maps decision failures to 409 with the decision code', async () => {
    const task = await readyableTask();
    const invalid = await rejection(workflow.transition({ taskId: task.id, to: 'MERGED', actor: po, expectedVersion: 0 }));
    expect([invalid.getStatus(), invalid.code]).toEqual([409, 'INVALID_TRANSITION']);
    const actor = await rejection(workflow.transition({ taskId: task.id, to: 'PLANNING', actor: po, expectedVersion: 0 }));
    expect([actor.getStatus(), actor.code]).toEqual([409, 'ACTOR_NOT_PERMITTED']);
    const bare = await tasksSvc.create(projectId, { kind: 'task', title: 'no criteria', requiredRole: 'backend', repositoryId: repoId }, po);
    await workflow.transition({ taskId: bare.id, to: 'PLANNING', actor: pm, expectedVersion: 0 });
    const guard = await rejection(workflow.transition({ taskId: bare.id, to: 'READY', actor: po, expectedVersion: 1 }));
    expect([guard.getStatus(), guard.code, guard.detail]).toEqual([409, 'GUARD_FAILED', 'task has no acceptance criteria']);
  });

  it('caller-supplied evidence is recorded but never trusted', async () => {
    const task = await readyableTask();
    await forceStatus(task.id, 'IMPLEMENTATION_COMPLETE');
    const err = await rejection(
      workflow.transition({ taskId: task.id, to: 'PR_OPEN', actor: sys, expectedVersion: 0, evidence: [{ type: 'pull_request', id: newId() }] }),
    );
    expect(err.code).toBe('GUARD_FAILED');
    expect(await transitionsOf(task.id)).toBe(0);
  });

  it('BLOCKED stores the prior state and reason; unblocking restores and clears them', async () => {
    const task = await readyableTask();
    await workflow.transition({ taskId: task.id, to: 'PLANNING', actor: pm, expectedVersion: 0 });
    const blocked = await workflow.transition({ taskId: task.id, to: 'BLOCKED', actor: pm, expectedVersion: 1, reason: 'waiting on API key' });
    expect(blocked.task).toMatchObject({ status: 'BLOCKED', statusBeforeBlock: 'PLANNING', blockedReason: 'waiting on API key' });
    const back = await workflow.transition({ taskId: task.id, to: 'PLANNING', actor: po, expectedVersion: 2 });
    expect(back.task).toMatchObject({ status: 'PLANNING', statusBeforeBlock: null, blockedReason: null });
  });

  it('applies cycle counters and the escalation redirect', async () => {
    const task = await readyableTask();
    await infra.ownerPool.query(`UPDATE tasks SET status = 'CHANGES_REQUESTED', review_cycles = 3 WHERE id = $1`, [task.id]);
    const r = await workflow.transition({ taskId: task.id, to: 'IN_PROGRESS', actor: sys, expectedVersion: 0 });
    expect(r.task).toMatchObject({ status: 'BLOCKED', statusBeforeBlock: 'CHANGES_REQUESTED', blockedReason: 'ESCALATED' });
    expect((await workflow.history(task.id))[0]).toMatchObject({ fromStatus: 'CHANGES_REQUESTED', toStatus: 'BLOCKED' });
  });

  it('reads approvals from the database, only for this task', async () => {
    const task = await readyableTask();
    const other = await readyableTask();
    const insertApproval = async (subjectId: string) => {
      const id = newId();
      await infra.ownerPool.query(
        `INSERT INTO approvals (id, project_id, kind, subject_type, subject_id, summary, details, requested_by, status, decided_by, decided_at)
         VALUES ($1, $2, 'scope_change', 'task', $3, 'cancel it', '{}', '{"type":"system","component":"test"}', 'approved', $4, now())`,
        [id, projectId, subjectId, (po as { userId: string }).userId],
      );
      return id;
    };
    const foreign = await insertApproval(other.id);
    const denied = await rejection(workflow.transition({ taskId: task.id, to: 'CANCELLED', actor: pm, expectedVersion: 0, approvalId: foreign }));
    expect(denied.code).toBe('GUARD_FAILED');
    const own = await insertApproval(task.id);
    const ok = await workflow.transition({ taskId: task.id, to: 'CANCELLED', actor: pm, expectedVersion: 0, approvalId: own });
    expect(ok.task.status).toBe('CANCELLED');
  });

  describe('approvals as facts (final review)', () => {
    const ownerId = () => (po as { userId: string }).userId;
    async function approval(subjectId: string, opts: { kind?: string; status?: string; decidedBy?: string; expiresAt?: string } = {}) {
      const id = newId();
      await infra.ownerPool.query(
        `INSERT INTO approvals (id, project_id, kind, subject_type, subject_id, summary, details, requested_by, status, decided_by, decided_at, expires_at)
         VALUES ($1, $2, $3, 'task', $4, 's', '{}', '{"type":"system","component":"test"}', $5, $6, now(), $7)`,
        [id, projectId, opts.kind ?? 'resume_escalated', subjectId, opts.status ?? 'approved', opts.decidedBy ?? ownerId(), opts.expiresAt ?? null],
      );
      return id;
    }
    const escalate = (id: string, before = 'PLANNING') =>
      infra.ownerPool.query(`UPDATE tasks SET status = 'BLOCKED', status_before_block = $2, blocked_reason = 'ESCALATED' WHERE id = $1`, [id, before]);

    it('an approval authorises one transition only, and is recorded on it (Important 1, 5)', async () => {
      const task = await readyableTask();
      await escalate(task.id);
      const a = await approval(task.id);
      const r1 = await workflow.transition({ taskId: task.id, to: 'PLANNING', actor: po, expectedVersion: 0, approvalId: a });
      const [h] = await workflow.history(task.id);
      expect(h!.evidence).toContainEqual({ type: 'approval', id: a });
      const { rows } = await infra.ownerPool.query(`SELECT data FROM audit.events WHERE action = 'task.transitioned' AND subject_id = $1`, [task.id]);
      expect(rows[0].data).toMatchObject({ approvalId: a });

      await escalate(task.id);
      const reuse = await rejection(workflow.transition({ taskId: task.id, to: 'PLANNING', actor: po, expectedVersion: r1.task.version, approvalId: a }));
      expect([reuse.code, reuse.detail]).toEqual(['GUARD_FAILED', expect.stringContaining('already used')]);
    });

    it('an expired approval does not count', async () => {
      const task = await readyableTask();
      await escalate(task.id);
      const a = await approval(task.id, { expiresAt: new Date(Date.now() - 60_000).toISOString() });
      const err = await rejection(workflow.transition({ taskId: task.id, to: 'PLANNING', actor: po, expectedVersion: 0, approvalId: a }));
      expect([err.code, err.detail]).toEqual(['GUARD_FAILED', expect.stringContaining('expired')]);
    });

    it('only an owner decision counts as the PO (Important 2)', async () => {
      const task = await readyableTask();
      await escalate(task.id);
      const viewerId = newId();
      await infra.ownerPool.query(`INSERT INTO users (id, email, display_name, role, password_hash) VALUES ($1, $2, 'Viewer', 'viewer', 'x')`, [viewerId, `viewer-${viewerId}@aether.test`]);
      const a = await approval(task.id, { decidedBy: viewerId });
      expect((await rejection(workflow.transition({ taskId: task.id, to: 'PLANNING', actor: po, expectedVersion: 0, approvalId: a }))).code).toBe('GUARD_FAILED');
    });

    it('resuming an escalation resets the counter that escalated it (Important 6)', async () => {
      const task = await readyableTask();
      await infra.ownerPool.query(`UPDATE tasks SET status = 'CHANGES_REQUESTED', review_cycles = 3 WHERE id = $1`, [task.id]);
      const blocked = await workflow.transition({ taskId: task.id, to: 'IN_PROGRESS', actor: sys, expectedVersion: 0 });
      expect(blocked.task).toMatchObject({ status: 'BLOCKED', blockedReason: 'ESCALATED', reviewCycles: 3 });
      const a = await approval(task.id);
      const resumed = await workflow.transition({ taskId: task.id, to: 'CHANGES_REQUESTED', actor: po, expectedVersion: 1, approvalId: a });
      expect(resumed.task).toMatchObject({ status: 'CHANGES_REQUESTED', reviewCycles: 0 });
    });
  });

  it('invariant 6: every task_transitions row has a matching audit row', async () => {
    const transitions = await count('SELECT count(*)::int AS n FROM task_transitions', []);
    const audits = await count(`SELECT count(*)::int AS n FROM audit.events WHERE action = 'task.transitioned'`, []);
    expect(transitions).toBeGreaterThan(5);
    expect(audits).toBe(transitions);
    const orphans = await count(
      `SELECT count(*)::int AS n FROM task_transitions tt
       WHERE NOT EXISTS (SELECT 1 FROM audit.events e WHERE e.action = 'task.transitioned' AND e.subject_id = tt.task_id::text
                         AND e.data->>'transitionId' = tt.id::text)`,
      [],
    );
    expect(orphans).toBe(0);
  });
});
