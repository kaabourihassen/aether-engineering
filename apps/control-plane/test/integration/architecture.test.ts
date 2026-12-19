import type { ArchitectureProposal, ProjectPlan } from '@aether/contracts';
import { createOwner, type Infra, login, startApp, startInfra, type TestApp } from './harness.js';
import { fixture, Po } from './planning-sim.js';
import { claim, complete, runToCompletion } from './runtime-sim.js';

let infra: Infra;
let t: TestApp;
let po: Po;
const samplePlan = () => fixture<ProjectPlan>('ProjectPlan.sample-shop');
const sampleArchitecture = () => fixture<ArchitectureProposal>('ArchitectureProposal.sample-shop');
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await infra.ownerPool.query(text, params)).rows as T[];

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

/** A project whose sample plan is pending approval; returns the PM run's token for replay tests. */
async function pendingPlan() {
  const projectId = await po.project();
  await po.submit(projectId);
  const [pm] = await po.runs(projectId);
  const token = await claim(t, pm!.id);
  await complete(t, pm!.id, token, samplePlan() as never, 'outputs/ProjectPlan@1');
  const [approval] = await po.approvals(projectId, 'plan');
  return { projectId, pmRunId: pm!.id, token, approvalId: approval!.id };
}

const tlRuns = async (projectId: string, purpose: string) => (await po.runs(projectId, 'tech-lead')).filter((r) => r.purpose === purpose);

describe('plan approval → epics and stories → TL architecture', () => {
  it('materialises the approved plan once and starts the TL architecture run (Review Focus 3)', async () => {
    const { projectId, pmRunId, token, approvalId } = await pendingPlan();
    expect((await po.post(`/api/v1/approvals/${approvalId}/approve`)).status).toBe(200);

    const tasks = await q<{ id: string; kind: string; status: string; title: string; parent_id: string | null; priority: string; plan_approval_id: string; spec: Record<string, unknown> }>(
      'SELECT id, kind, status, title, parent_id, priority, plan_approval_id, spec FROM tasks WHERE project_id = $1 ORDER BY key', [projectId]);
    expect(tasks.filter((x) => x.kind === 'epic')).toHaveLength(2);
    expect(tasks.filter((x) => x.kind === 'story')).toHaveLength(6);
    // doc 12 §1: epics and stories are outside the task state machine (derived status); they carry the plan approval.
    expect(tasks.every((x) => x.status === 'CREATED' && x.plan_approval_id === approvalId)).toBe(true);

    const s2 = tasks.find((x) => x.title === 'Browse and search products')!;
    const e1 = tasks.find((x) => x.title === 'Catalogue')!;
    expect(s2).toMatchObject({ parent_id: e1.id, priority: 'P0', spec: { planRef: 'S2', dependsOn: ['S1'] } });
    expect((await q('SELECT ref, text FROM acceptance_criteria WHERE task_id = $1 ORDER BY position', [s2.id])).map((c) => c.ref)).toEqual(['AC1', 'AC2']);

    expect((await q('SELECT status FROM requirement_documents WHERE project_id = $1', [projectId]))[0]!.status).toBe('approved');
    const [plan] = await q<{ status: string; task_map: Record<string, string> }>('SELECT status, task_map FROM project_plans WHERE approval_id = $1', [approvalId]);
    expect(plan!.status).toBe('approved');
    expect(Object.keys(plan!.task_map).sort()).toEqual(['E1', 'E2', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6']);

    const [architecture, ...more] = await tlRuns(projectId, 'architecture');
    expect(more).toEqual([]);
    expect(architecture!.input).toMatchObject({ plan: { summary: samplePlan().summary } });
    expect((architecture!.input.stories as unknown[]).length).toBe(6);

    // Delivered twice: a double-clicked approve and a replayed PM completion create nothing new.
    expect((await po.post(`/api/v1/approvals/${approvalId}/approve`)).status).toBe(409);
    expect((await complete(t, pmRunId, token, samplePlan() as never, 'outputs/ProjectPlan@1')).status).toBe(200);
    expect((await q('SELECT count(*)::int AS n FROM tasks WHERE project_id = $1', [projectId]))[0]!.n).toBe(8);
    expect(await tlRuns(projectId, 'architecture')).toHaveLength(1);
  });

  it('turns ADR drafts into proposed documents with approvals; the first breakdown starts once architecture is accepted', async () => {
    const { projectId, approvalId } = await pendingPlan();
    await po.post(`/api/v1/approvals/${approvalId}/approve`);
    const [architecture] = await tlRuns(projectId, 'architecture');
    expect((await runToCompletion(t, architecture!.id, sampleArchitecture() as never, 'outputs/ArchitectureProposal@1')).body).toEqual({ status: 'SUCCEEDED' });

    const docs = await q<{ id: string; kind: string; status: string; title: string; scope: string }>(
      'SELECT id, kind, status, title, scope FROM memory_documents WHERE project_id = $1 ORDER BY created_at, title', [projectId]);
    const overview = docs.find((d) => d.kind === 'architecture')!;
    expect(overview).toMatchObject({ status: 'active', scope: 'project' });
    const adrs = docs.filter((d) => d.kind === 'adr');
    expect(adrs.map((d) => d.status)).toEqual(['proposed', 'proposed']);
    const queued = await q(`SELECT 1 FROM outbox_events WHERE destination = 'queue:memory-index' AND payload->>'documentId' = $1`, [overview.id]);
    expect(queued).toHaveLength(1);

    const adrApprovals = await po.approvals(projectId, 'architecture');
    expect(adrApprovals.map((a) => [a.status, a.subject_type])).toEqual([['pending', 'memory_document'], ['pending', 'memory_document']]);
    expect(adrApprovals.map((a) => a.subject_id).sort()).toEqual(adrs.map((d) => d.id).sort());
    expect(await tlRuns(projectId, 'breakdown')).toEqual([]); // architecture not accepted yet

    // One ADR approved: active; the other rejected: archived, and the TL revises with the PO's note.
    const [first, second] = adrApprovals;
    await po.post(`/api/v1/approvals/${first!.id}/approve`);
    expect((await q('SELECT status FROM memory_documents WHERE id = $1', [first!.subject_id]))[0]!.status).toBe('active');
    await po.post(`/api/v1/approvals/${second!.id}/reject`, { note: 'Use the existing mail service instead' });
    expect((await q('SELECT status FROM memory_documents WHERE id = $1', [second!.subject_id]))[0]!.status).toBe('archived');
    const revisions = await tlRuns(projectId, 'architecture');
    expect(revisions).toHaveLength(2);
    expect(String(revisions[1]!.input.feedback)).toContain('Use the existing mail service instead');
    expect(await tlRuns(projectId, 'breakdown')).toEqual([]); // a revision is running

    // The revision has no new ADRs: architecture is accepted and the first story (S1) gets its breakdown run.
    const revised = { ...sampleArchitecture(), adrDrafts: [] };
    await runToCompletion(t, revisions[1]!.id, revised, 'outputs/ArchitectureProposal@1');
    const overviews = await q<{ status: string }>(`SELECT status FROM memory_documents WHERE project_id = $1 AND kind = 'architecture' ORDER BY created_at`, [projectId]);
    expect(overviews.map((d) => d.status)).toEqual(['superseded', 'active']);
    const [breakdown, ...others] = await tlRuns(projectId, 'breakdown');
    expect(others).toEqual([]);
    const [s1] = await q<{ id: string }>(`SELECT id FROM tasks WHERE project_id = $1 AND spec->>'planRef' = 'S1'`, [projectId]);
    expect(breakdown).toMatchObject({ task_id: s1!.id, project_id: projectId });
    expect(breakdown!.input).toMatchObject({ story: { id: s1!.id, ref: 'S1', title: 'Manage products' } });
    // The constitution's task section renders for a breakdown run (doc 05: the TL works on the story).
    const [story] = await q<{ key: string }>('SELECT key FROM tasks WHERE id = $1', [s1!.id]);
    expect(breakdown!.input.context).toMatchObject({ project: { name: expect.any(String) }, task: { key: story!.key, title: 'Manage products' } });
  });
});
