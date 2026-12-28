import type { TaskBreakdown } from '@aether/contracts';
import { ApprovalsService } from '../../src/approvals/approvals.service.js';
import { DB, type Db } from '../../src/database/database.module.js';
import { MemoryService } from '../../src/memory/memory.service.js';
import { PLANNING_ACTOR } from '../../src/planning/planning.service.js';
import { WorkflowHooks } from '../../src/workflow/policy-hooks.js';
import { tasks } from '../../src/database/schema.js';
import { eq } from 'drizzle-orm';
import { createOwner, type Infra, login, startApp, startInfra, type TestApp } from './harness.js';
import { fixture, Po, readyForBreakdown as sharedReady } from './planning-sim.js';
import { runToCompletion } from './runtime-sim.js';

let infra: Infra;
let t: TestApp;
let po: Po;
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await infra.ownerPool.query(text, params)).rows as T[];
const breakdownFor = (storyId: string, over: Partial<TaskBreakdown> = {}): TaskBreakdown => ({ ...fixture<TaskBreakdown>('TaskBreakdown.sample-shop'), storyId, ...over });
type TaskRow = { id: string; key: string; title: string; status: string; required_role: string | null; repository_id: string | null; spec: Record<string, unknown>; version: number };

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

const readyForBreakdown = (opts: { repositories: number }) => sharedReady(po, opts);
const breakdowns = async (projectId: string) => (await po.runs(projectId, 'tech-lead')).filter((r) => r.purpose === 'breakdown');
const storyTasks = (storyId: string) =>
  q<TaskRow>("SELECT id, key, title, status, required_role, repository_id, spec, version FROM tasks WHERE parent_id = $1 ORDER BY spec->>'planRef'", [storyId]);

describe('TL breakdown → tasks → READY (M2 AC 5)', () => {
  it('creates tasks with criteria and required_role; dependency-free ones become READY; breakdowns walk the stories', async () => {
    const { projectId, repoIds } = await readyForBreakdown({ repositories: 1 });
    const [first] = await breakdowns(projectId);
    const storyId = first!.task_id!;
    expect((await runToCompletion(t, first!.id, breakdownFor(storyId) as never, 'outputs/TaskBreakdown@1')).body).toEqual({ status: 'SUCCEEDED' });

    const created = await storyTasks(storyId);
    expect(created.map((x) => [x.title, x.required_role, x.status])).toEqual([
      ['Products table and migration', 'backend', 'READY'],
      ['Seller product endpoints', 'backend', 'PLANNING'], // depends on T1
      ['Seller product form', 'frontend', 'PLANNING'], // depends on T2
    ]);
    expect(created.every((x) => x.repository_id === repoIds[0])).toBe(true);
    expect(created[1]!.spec).toMatchObject({ planRef: 'T2', objective: 'Create, edit and archive products.', likelyPaths: ['src/products/'], contractRefs: ['listProducts'], estimatedSize: 'M' });
    expect((await q('SELECT ref FROM acceptance_criteria WHERE task_id = $1 ORDER BY position', [created[1]!.id])).map((c) => c.ref)).toEqual(['AC-1', 'AC-2']);
    const deps = await q<{ task_id: string; depends_on_id: string }>('SELECT task_id, depends_on_id FROM task_dependencies WHERE task_id = ANY($1::uuid[])', [created.map((x) => x.id)]);
    expect(deps).toEqual(expect.arrayContaining([{ task_id: created[1]!.id, depends_on_id: created[0]!.id }, { task_id: created[2]!.id, depends_on_id: created[1]!.id }]));
    // T2's effect tells the scheduler (Task 5) there is work.
    expect(await q(`SELECT 1 FROM outbox_events WHERE destination = 'workflow:scheduler.notify' AND payload->>'taskId' = $1`, [created[0]!.id])).toHaveLength(1);

    // doc 12 T19: when a dependency is merged its dependents are re-evaluated (MERGED itself arrives in M5).
    await infra.ownerPool.query(`UPDATE tasks SET status = 'MERGED' WHERE id = $1`, [created[0]!.id]);
    const db = t.app.get<Db>(DB);
    await db.transaction(async (tx) => {
      const [merged] = await tx.select().from(tasks).where(eq(tasks.id, created[0]!.id));
      await t.app.get(WorkflowHooks).taskTransitioned(tx, merged!, 'AWAITING_HUMAN_APPROVAL');
    });
    expect((await storyTasks(storyId)).map((x) => x.status)).toEqual(['MERGED', 'READY', 'PLANNING']);

    // The next story in dependency order gets its breakdown; after the last story there is none.
    let runs = await breakdowns(projectId);
    expect(runs).toHaveLength(2);
    for (let i = 2; i <= 6; i++) {
      const next = runs[runs.length - 1]!;
      await runToCompletion(t, next.id, breakdownFor(next.task_id!) as never, 'outputs/TaskBreakdown@1');
      runs = await breakdowns(projectId);
      expect(runs).toHaveLength(Math.min(i + 1, 6));
    }
    const order = await q<{ ref: string }>(
      `SELECT s.spec->>'planRef' AS ref FROM agent_runs r JOIN tasks s ON s.id = r.task_id WHERE r.project_id = $1 AND r.purpose = 'breakdown' ORDER BY r.queued_at`, [projectId]);
    expect(order.map((o) => o.ref)).toEqual(['S1', 'S2', 'S3', 'S4', 'S5', 'S6']);
  });

  it('an invalid breakdown creates nothing and is retried; without one enabled repository tasks stay PLANNING', async () => {
    const { projectId } = await readyForBreakdown({ repositories: 0 });
    const [first] = await breakdowns(projectId);
    const storyId = first!.task_id!;
    const wrong = breakdownFor('00000000-0000-4000-8000-000000000009');
    expect((await runToCompletion(t, first!.id, wrong as never, 'outputs/TaskBreakdown@1')).body).toEqual({ status: 'FAILED' });
    expect((await q('SELECT error FROM agent_runs WHERE id = $1', [first!.id]))[0]!.error).toMatchObject({ code: 'BREAKDOWN_INVALID' });
    expect(await storyTasks(storyId)).toEqual([]);
    const [, retry] = await breakdowns(projectId);
    expect(retry).toMatchObject({ task_id: storyId });
    expect(retry!.input.previousErrors).toEqual([`storyId is not the run's story ${storyId}`]);

    await runToCompletion(t, retry!.id, breakdownFor(storyId) as never, 'outputs/TaskBreakdown@1');
    const created = await storyTasks(storyId);
    expect(created.map((x) => [x.status, x.repository_id])).toEqual([['PLANNING', null], ['PLANNING', null], ['PLANNING', null]]);
  });

  it('nothing becomes READY while an ADR is pending or an architecture revision runs (Review Focus 4)', async () => {
    const { projectId } = await readyForBreakdown({ repositories: 1 });
    const db = t.app.get<Db>(DB);
    // A new ADR awaits the PO (e.g. from a later proposal) before the first breakdown lands.
    const adr = await db.transaction(async (tx) => {
      const doc = await t.app.get(MemoryService).createDocument(
        { scope: 'project', projectId, kind: 'adr', title: 'ADR: Cache the catalogue', bodyMd: '# ADR', source: { type: 'test' }, status: 'proposed' }, PLANNING_ACTOR, tx);
      return t.app.get(ApprovalsService).request(tx, {
        projectId, kind: 'architecture', subjectType: 'memory_document', subjectId: doc.id, summary: 'ADR: Cache the catalogue', details: {}, requestedBy: PLANNING_ACTOR,
      });
    });
    const [first] = await breakdowns(projectId);
    await runToCompletion(t, first!.id, breakdownFor(first!.task_id!) as never, 'outputs/TaskBreakdown@1');
    const [t1] = await storyTasks(first!.task_id!);
    expect(t1!.status).toBe('PLANNING');
    const refused = await po.agent.post(`/api/v1/tasks/${t1!.id}/transitions`).set('x-csrf-token', po.csrf).set('If-Match', `"${t1!.version}"`).send({ to: 'READY' });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'GUARD_FAILED' });
    expect(refused.body.detail).toContain('architecture');

    // Approving the last pending ADR releases the dependency-free task, not its dependents.
    await po.post(`/api/v1/approvals/${adr.id}/approve`);
    expect((await storyTasks(first!.task_id!)).map((x) => x.status)).toEqual(['READY', 'PLANNING', 'PLANNING']);

    // An architecture revision in progress holds readiness too.
    const second = (await breakdowns(projectId))[1]!;
    await infra.ownerPool.query(
      `INSERT INTO agent_runs (id, root_run_id, agent_key, agent_version, agent_version_id, prompt_sha256, output_schema, model_policy, purpose, project_id, max_attempts, status, input, limits, allowed_tools, idempotency_key, request_hash, created_by)
       SELECT gen_random_uuid(), gen_random_uuid(), agent_key, agent_version, agent_version_id, prompt_sha256, 'outputs/ArchitectureProposal@1', model_policy, 'architecture', project_id, max_attempts, 'QUEUED', '{}', limits, allowed_tools, 'workflow:test-revision:' || id, request_hash, created_by
       FROM agent_runs WHERE id = $1`, [second.id]);
    await runToCompletion(t, second.id, breakdownFor(second.task_id!) as never, 'outputs/TaskBreakdown@1');
    expect((await storyTasks(second.task_id!)).map((x) => x.status)).toEqual(['PLANNING', 'PLANNING', 'PLANNING']);
  });

  it('tasks broken down before any repository was enabled are linked when the only one is enabled (IN-129)', async () => {
    const { projectId } = await readyForBreakdown({ repositories: 0 });
    const [first] = await breakdowns(projectId);
    await runToCompletion(t, first!.id, breakdownFor(first!.task_id!) as never, 'outputs/TaskBreakdown@1');
    const before = await storyTasks(first!.task_id!);
    expect(before.map((x) => [x.status, x.repository_id])).toEqual([['PLANNING', null], ['PLANNING', null], ['PLANNING', null]]);
    await infra.ownerPool.query(`UPDATE tasks SET status = 'CANCELLED' WHERE id = $1`, [before[2]!.id]); // ended: left alone

    const repo = await po.post(`/api/v1/projects/${projectId}/repositories`, { fullName: `acme/late-${projectId.slice(0, 6)}`, defaultBranch: 'main', enabled: false });
    expect((await storyTasks(first!.task_id!)).every((x) => x.repository_id === null)).toBe(true); // registered, not enabled
    expect((await po.post(`/api/v1/repositories/${repo.body.id as string}/enable`)).status).toBe(200);

    const after = await storyTasks(first!.task_id!);
    expect(after.map((x) => [x.status, x.repository_id])).toEqual([['READY', repo.body.id], ['PLANNING', repo.body.id], ['CANCELLED', null]]);
    const [audit] = await q<{ data: { repositoryId: string; tasks: string[] } }>(`SELECT data FROM audit.events WHERE action = 'tasks.repository_linked' AND project_id = $1`, [projectId]);
    expect(audit!.data).toEqual({ repositoryId: repo.body.id, tasks: expect.arrayContaining([before[0]!.id, before[1]!.id]) });

    // A second enabled repository is ambiguous: nothing more is linked (the PO picks).
    const [s2] = (await breakdowns(projectId)).filter((r) => r.status === 'QUEUED');
    const other = await po.post(`/api/v1/projects/${projectId}/repositories`, { fullName: `acme/second-${projectId.slice(0, 6)}`, defaultBranch: 'main', enabled: false });
    await po.post(`/api/v1/repositories/${other.body.id as string}/enable`);
    await runToCompletion(t, s2!.id, breakdownFor(s2!.task_id!) as never, 'outputs/TaskBreakdown@1');
    await po.post(`/api/v1/repositories/${other.body.id as string}/enable`);
    expect((await storyTasks(s2!.task_id!)).every((x) => x.repository_id === null)).toBe(true);
  });
});
