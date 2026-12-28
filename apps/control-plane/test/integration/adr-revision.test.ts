import type { AdrRevision, TaskBreakdown } from '@aether/contracts';
import { createOwner, type Infra, login, startApp, startInfra, type TestApp } from './harness.js';
import { fixture, Po, readyForBreakdown } from './planning-sim.js';
import { runToCompletion } from './runtime-sim.js';

let infra: Infra;
let t: TestApp;
let po: Po;
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await infra.ownerPool.query(text, params)).rows as T[];
type TaskRow = { id: string; parent_id: string; key: string; title: string; description: string; status: string; version: number; spec: Record<string, unknown> };

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
  const { agent, csrf } = await login(t);
  po = new Po(t, infra, agent, csrf);
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

const revisions = async (projectId: string) => (await po.runs(projectId, 'tech-lead')).filter((r) => r.purpose === 'adr_revision');
const architectureRuns = async (projectId: string) => (await po.runs(projectId, 'tech-lead')).filter((r) => r.purpose === 'architecture');
const storyTasks = (storyId: string) =>
  q<TaskRow>("SELECT id, parent_id, key, title, description, status, version, spec FROM tasks WHERE parent_id = $1 ORDER BY spec->>'planRef'", [storyId]);
const criteria = async (taskId: string) => (await q<{ ref: string; text: string }>('SELECT ref, text FROM acceptance_criteria WHERE task_id = $1 ORDER BY position', [taskId]));
const docStatus = async (id: string) => (await q<{ status: string; supersedes_id: string | null }>('SELECT status, supersedes_id FROM memory_documents WHERE id = $1', [id]))[0]!;

/** An accepted architecture (both ADRs approved) and the first story broken down into T1 (READY), T2, T3 (PLANNING). */
async function brokenDown() {
  const { projectId } = await readyForBreakdown(po, { repositories: 1 });
  const [first] = (await po.runs(projectId, 'tech-lead')).filter((r) => r.purpose === 'breakdown');
  const breakdown = (storyId: string): TaskBreakdown => ({ ...fixture<TaskBreakdown>('TaskBreakdown.sample-shop'), storyId });
  await runToCompletion(t, first!.id, breakdown(first!.task_id!) as never, 'outputs/TaskBreakdown@1');
  // Planning ends: every story is broken down (review I1: a revision waits for that).
  for (;;) {
    const next = (await po.runs(projectId, 'tech-lead')).find((r) => r.purpose === 'breakdown' && r.status === 'QUEUED');
    if (!next) break;
    await runToCompletion(t, next.id, breakdown(next.task_id!) as never, 'outputs/TaskBreakdown@1');
  }
  const adrs = await po.approvals(projectId, 'architecture');
  return { projectId, adr: adrs[0]!, other: adrs[1]!, tasks: await storyTasks(first!.task_id!) };
}

const revision = (changes: Array<{ taskId: string; title: string }>): AdrRevision => ({
  adr: { title: 'Express for the servers', context: 'The requirements fix Express.', decision: 'Use Express.', alternatives: ['Fastify'], consequences: ['Middleware, not plugins.'] },
  taskChanges: changes.map((c) => ({
    ...c, objective: `${c.title}: objective`, acceptanceCriteria: [`${c.title} works`, 'it is tested'], likelyPaths: ['apps/api/src/express/'],
    testExpectations: ['supertest against the Express app'], reason: 'ADR revised',
  })),
});

describe('revising an approved ADR (IN-128)', () => {
  it('starts one TL revision with the ADR, the note and only the tasks that have not started; it holds readiness', async () => {
    const { projectId, adr, tasks } = await brokenDown();
    const [t1, t2, t3] = tasks;
    await infra.ownerPool.query(`UPDATE tasks SET status = 'ASSIGNED' WHERE id = $1`, [t3!.id]);

    expect((await po.post(`/api/v1/approvals/${adr.id}/revise`, { note: '  ' })).status).toBe(400);
    const res = await po.post(`/api/v1/approvals/${adr.id}/revise`, { note: 'Use Express, not Fastify' });
    expect(res.status).toBe(202);
    const [run, ...more] = await revisions(projectId);
    expect(more).toEqual([]);
    expect(res.body).toEqual({ runId: run!.id });
    const input = run!.input as { adr: Record<string, unknown>; feedback: string; tasks: Array<{ id: string; key: string; acceptanceCriteria: string[] }> };
    expect(input.adr).toMatchObject({ documentId: adr.subject_id, title: adr.summary });
    expect(String(input.adr.bodyMd)).toContain('## Decision');
    expect(input.feedback).toBe('Use Express, not Fastify');
    const ids = input.tasks.map((x) => x.id);
    expect(ids).toEqual(expect.arrayContaining([t1!.id, t2!.id]));
    expect(ids).not.toContain(t3!.id);
    expect(input.tasks.find((x) => x.id === t2!.id)!.acceptanceCriteria.length).toBeGreaterThan(0);

    // Review Focus 1: a second request while one runs creates nothing.
    const again = await po.post(`/api/v1/approvals/${adr.id}/revise`, { note: 'again' });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: 'REVISION_IN_PROGRESS' });
    expect(await revisions(projectId)).toHaveLength(1);

    // While the revision runs, no task becomes READY.
    await infra.ownerPool.query(`UPDATE tasks SET status = 'PLANNING' WHERE id = $1`, [t1!.id]);
    const [now] = await q<{ version: number }>('SELECT version FROM tasks WHERE id = $1', [t1!.id]);
    const refused = await po.agent.post(`/api/v1/tasks/${t1!.id}/transitions`).set('x-csrf-token', po.csrf).set('If-Match', `"${now!.version}"`).send({ to: 'READY' });
    expect(refused.status).toBe(409);
    expect(refused.body.detail).toContain('architecture');
  });

  it('proposes the replacement; approving it supersedes the old ADR and rewrites the tasks still not started', async () => {
    const { projectId, adr, tasks } = await brokenDown();
    const [t1, t2, t3] = tasks;
    await po.post(`/api/v1/approvals/${adr.id}/revise`, { note: 'Use Express' });
    const [run] = await revisions(projectId);

    // Review Focus 4: a task outside the input (or twice) is invalid and retried with the errors.
    const outside = revision([{ taskId: '00000000-0000-4000-8000-000000000009', title: 'Nope' }, { taskId: t1!.id, title: 'A' }, { taskId: t1!.id, title: 'B' }]);
    expect((await runToCompletion(t, run!.id, outside as never, 'outputs/AdrRevision@1')).body).toEqual({ status: 'FAILED' });
    expect((await q('SELECT error FROM agent_runs WHERE id = $1', [run!.id]))[0]!.error).toMatchObject({ code: 'ADR_REVISION_INVALID' });
    const [, retry] = await revisions(projectId);
    expect(retry!.input.previousErrors).toEqual([
      'taskChanges[0].taskId 00000000-0000-4000-8000-000000000009 is not one of the tasks given',
      `taskChanges[2].taskId ${t1!.id} is listed twice`,
    ]);

    await runToCompletion(t, retry!.id, revision([{ taskId: t1!.id, title: 'Products table (Express)' }, { taskId: t2!.id, title: 'Seller endpoints (Express)' }]) as never, 'outputs/AdrRevision@1');
    const pending = (await po.approvals(projectId, 'architecture')).filter((a) => a.status === 'pending');
    expect(pending).toHaveLength(1);
    const proposal = pending[0]!;
    expect(proposal.summary).toBe('ADR: Express for the servers');
    expect(await docStatus(proposal.subject_id)).toMatchObject({ status: 'proposed' });
    const details = proposal.details as { revision: { supersedesDocumentId: string; approvalId: string; feedback: string; taskChanges: Array<Record<string, unknown>> } };
    expect(details.revision).toMatchObject({ supersedesDocumentId: adr.subject_id, approvalId: adr.id, feedback: 'Use Express' });
    expect(details.revision.taskChanges[0]).toMatchObject({
      taskId: t1!.id, key: t1!.key, title: 'Products table (Express)',
      before: { title: t1!.title, objective: t1!.description, acceptanceCriteria: (await criteria(t1!.id)).map((c) => c.text) },
    });
    // The detail page reads the same approval.
    expect((await po.agent.get(`/api/v1/approvals/${proposal.id}`)).body.details.revision.taskChanges).toHaveLength(2);

    // Review Focus 2: T2 starts before the PO decides; it is skipped.
    await infra.ownerPool.query(`UPDATE tasks SET status = 'ASSIGNED' WHERE id = $1`, [t2!.id]);
    expect((await po.post(`/api/v1/approvals/${proposal.id}/approve`)).status).toBe(200);

    expect(await docStatus(adr.subject_id)).toMatchObject({ status: 'superseded' });
    expect(await docStatus(proposal.subject_id)).toEqual({ status: 'active', supersedes_id: adr.subject_id });
    const [n1, n2, n3] = await storyTasks(t1!.parent_id);
    expect(n1).toMatchObject({ title: 'Products table (Express)', description: 'Products table (Express): objective', version: t1!.version + 1 });
    expect(n1!.spec).toMatchObject({
      objective: 'Products table (Express): objective', planRef: 'T1', likelyPaths: ['apps/api/src/express/'], testExpectations: ['supertest against the Express app'],
    });
    expect(await criteria(t1!.id)).toEqual([{ ref: 'AC-1', text: 'Products table (Express) works' }, { ref: 'AC-2', text: 'it is tested' }]);
    expect(n2).toMatchObject({ title: t2!.title, version: t2!.version });
    expect(n3!.title).toBe(t3!.title);
    const [audit] = await q<{ data: { applied: string[]; skipped: Array<{ taskId: string; status: string }> } }>(
      `SELECT data FROM audit.events WHERE action = 'adr.revised' AND project_id = $1`, [projectId]);
    expect(audit!.data).toMatchObject({ applied: [t1!.id], skipped: [{ taskId: t2!.id, status: 'ASSIGNED' }] });
    expect(await q(`SELECT 1 FROM audit.events WHERE action = 'task.amended' AND subject_id = $1`, [t1!.id])).toHaveLength(1);
    expect(await architectureRuns(projectId)).toHaveLength(1); // only the first proposal

    // Review Focus 5: the old ADR is superseded now; it cannot be revised again. A pending approval cannot be either.
    expect((await po.post(`/api/v1/approvals/${adr.id}/revise`, { note: 'x' })).body).toMatchObject({ code: 'GUARD_FAILED' });
  });

  it('a rejected replacement changes nothing and starts no architecture run (Review Focus 3)', async () => {
    const { projectId, adr, tasks } = await brokenDown();
    await po.post(`/api/v1/approvals/${adr.id}/revise`, { note: 'Use Express' });
    const bad = revision([{ taskId: '00000000-0000-4000-8000-000000000009', title: 'Nope' }]);
    for (const i of [0, 1]) await runToCompletion(t, (await revisions(projectId))[i]!.id, bad as never, 'outputs/AdrRevision@1');
    const third = (await revisions(projectId))[2]!;
    await runToCompletion(t, third.id, revision([{ taskId: tasks[0]!.id, title: 'Changed' }]) as never, 'outputs/AdrRevision@1');
    const [proposal] = (await po.approvals(projectId, 'architecture')).filter((a) => a.status === 'pending');
    expect((await po.post(`/api/v1/approvals/${proposal!.id}/revise`, { note: 'x' })).status).toBe(409);

    expect((await po.post(`/api/v1/approvals/${proposal!.id}/reject`, { note: 'Not like this' })).status).toBe(200);
    expect(await docStatus(proposal!.subject_id)).toMatchObject({ status: 'archived' });
    expect(await docStatus(adr.subject_id)).toMatchObject({ status: 'active' });
    expect((await storyTasks(tasks[0]!.parent_id))[0]!.title).toBe(tasks[0]!.title);
    expect(await architectureRuns(projectId)).toHaveLength(1);

    // The PO can ask again, and the new request gets its own retries (review I2).
    expect((await po.post(`/api/v1/approvals/${adr.id}/revise`, { note: 'Use Express + TypeScript' })).status).toBe(202);
    await runToCompletion(t, (await revisions(projectId))[3]!.id, bad as never, 'outputs/AdrRevision@1');
    expect(await revisions(projectId)).toHaveLength(5);
  });

  it('waits until the Tech Lead has finished planning (review I1)', async () => {
    const { projectId } = await readyForBreakdown(po, { repositories: 1 });
    const [adr] = await po.approvals(projectId, 'architecture');
    const res = await po.post(`/api/v1/approvals/${adr!.id}/revise`, { note: 'Use Express' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'GUARD_FAILED' });
    expect(res.body.detail).toContain('still planning');
    expect(await revisions(projectId)).toEqual([]);
  });
});
