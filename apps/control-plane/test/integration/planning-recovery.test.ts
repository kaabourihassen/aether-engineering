/** Final-review findings on the PM/TL workflow (M2d): stalls, refused completions, lock order, retries, cross-story order. */
import type { ArchitectureProposal, ProjectPlan, TaskBreakdown } from '@aether/contracts';
import { problems } from '../../src/common/problem.js';
import { ReaperService } from '../../src/runs/reaper.service.js';
import { WorkflowHooks } from '../../src/workflow/policy-hooks.js';
import { bearer, createOwner, type Infra, login, startApp, startInfra, type TestApp } from './harness.js';
import { fixture, Po, readyForBreakdown, SAMPLE_REQUIREMENTS } from './planning-sim.js';
import { claim, runToCompletion } from './runtime-sim.js';

let infra: Infra;
let t: TestApp;
let po: Po;
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await infra.ownerPool.query(text, params)).rows as T[];
const samplePlan = () => fixture<ProjectPlan>('ProjectPlan.sample-shop') as never;
const sampleArchitecture = () => fixture<ArchitectureProposal>('ArchitectureProposal.sample-shop') as never;
const breakdownFor = (storyId: string) => ({ ...fixture<TaskBreakdown>('TaskBreakdown.sample-shop'), storyId }) as never;
const tlRuns = async (projectId: string, purpose: string) => (await po.runs(projectId, 'tech-lead')).filter((r) => r.purpose === purpose);
const storyTasks = (storyId: string) => q<{ id: string; status: string }>("SELECT id, status FROM tasks WHERE parent_id = $1 ORDER BY spec->>'planRef'", [storyId]);
const audits = (action: string, subjectId: string) => q('SELECT data FROM audit.events WHERE action = $1 AND subject_id = $2', [action, subjectId]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function failRun(runId: string) {
  const token = await claim(t, runId);
  const res = await t.http.post(`/internal/v1/runs/${runId}/fail`).set(bearer(token)).send({ workerId: 'sim', error: { class: 'FATAL', code: 'LLM_DOWN', message: 'the model is unavailable' } });
  expect(res.body.status).toBe('FAILED');
}

/** A project whose plan is pending (approve = true: approved, architecture run queued). */
async function planned(approve: boolean) {
  const projectId = await po.project();
  await po.submit(projectId);
  await runToCompletion(t, (await po.runs(projectId))[0]!.id, samplePlan(), 'outputs/ProjectPlan@1');
  const [approval] = await po.approvals(projectId, 'plan');
  if (approve) expect((await po.post(`/api/v1/approvals/${approval!.id}/approve`)).status).toBe(200);
  return { projectId, approvalId: approval!.id };
}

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

describe('a TL run that ends without success does not stall the plan (review C1)', () => {
  it('a failed or lost breakdown is retried; after the last attempt the next story is broken down', async () => {
    const { projectId } = await readyForBreakdown(po, { repositories: 1 });
    const [first] = await tlRuns(projectId, 'breakdown');
    const storyId = first!.task_id!;
    await failRun(first!.id);
    let runs = await tlRuns(projectId, 'breakdown');
    expect(runs.map((r) => [r.task_id, r.status])).toEqual([[storyId, 'FAILED'], [storyId, 'QUEUED']]);

    // The second attempt's worker disappears on its last lease attempt: the reaper escalates it.
    await claim(t, runs[1]!.id);
    await q(`UPDATE agent_runs SET lease_expires_at = now() - interval '1 second', attempt = max_attempts WHERE id = $1`, [runs[1]!.id]);
    expect((await t.app.get(ReaperService).reap()).escalated).toEqual([runs[1]!.id]);
    runs = await tlRuns(projectId, 'breakdown');
    expect(runs).toHaveLength(3);
    expect(runs[2]).toMatchObject({ task_id: storyId, status: 'QUEUED' });

    await failRun(runs[2]!.id);
    runs = await tlRuns(projectId, 'breakdown');
    expect(runs).toHaveLength(4);
    expect(runs[3]!.task_id).not.toBe(storyId); // S2
    expect(await audits('breakdown.failed', storyId)).toHaveLength(1);
  });

  it('an architecture run that keeps failing stops with architecture.failed; resume starts it again', async () => {
    const { projectId } = await planned(true);
    for (let i = 1; i <= 3; i++) {
      const runs = await tlRuns(projectId, 'architecture');
      expect(runs).toHaveLength(i);
      await failRun(runs[i - 1]!.id);
    }
    expect(await tlRuns(projectId, 'architecture')).toHaveLength(3);
    const [plan] = await q<{ id: string }>('SELECT id FROM project_plans WHERE project_id = $1', [projectId]);
    expect(await audits('architecture.failed', plan!.id)).toHaveLength(1);

    const resumed = await po.post(`/api/v1/projects/${projectId}/plans/${plan!.id}/resume`);
    expect(resumed.status).toBe(200);
    expect(await tlRuns(projectId, 'architecture')).toHaveLength(4);
    expect((await po.post(`/api/v1/projects/${projectId}/plans/${plan!.id}/resume`)).status).toBe(409); // already running
  });

  it('approving a plan while the tech-lead is disabled is refused and changes nothing', async () => {
    const { projectId, approvalId } = await planned(false);
    const toggle = (enabled: boolean) => po.agent.patch('/api/v1/agents/tech-lead').set('x-csrf-token', po.csrf).send({ enabled });
    expect((await toggle(false)).status).toBe(200);
    try {
      const res = await po.post(`/api/v1/approvals/${approvalId}/approve`);
      expect([res.status, res.body.code]).toEqual([409, 'POLICY_DENIED']);
    } finally {
      await toggle(true);
    }
    expect((await po.approvals(projectId, 'plan'))[0]!.status).toBe('pending');
    expect(await q('SELECT 1 FROM tasks WHERE project_id = $1', [projectId])).toEqual([]);
  });
});

describe('workflow policies inside a completion (review I1)', () => {
  it('a policy that refuses a completion fails the run with its reason and keeps none of its changes', async () => {
    const projectId = await po.project();
    await po.submit(projectId);
    const [pm] = await po.runs(projectId);
    const off = t.app.get(WorkflowHooks).onRunCompleting((_tx, run) =>
      run.id === pm!.id ? Promise.reject(problems.validation([{ path: 'criteria.0', message: 'ref and text are required' }])) : Promise.resolve());
    try {
      const res = await runToCompletion(t, pm!.id, samplePlan(), 'outputs/ProjectPlan@1');
      expect([res.status, res.body]).toEqual([200, { status: 'FAILED' }]);
    } finally {
      off();
    }
    expect((await po.runs(projectId))[0]!.error).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await po.approvals(projectId, 'plan')).toEqual([]); // the plan policy's approval was rolled back
  });
});

describe('locks and retries (review I2, I4)', () => {
  it('a new revision waits for a PM completion in flight instead of deadlocking with it', async () => {
    const projectId = await po.project();
    await po.submit(projectId);
    const [pm] = await po.runs(projectId);
    const [doc] = await q<{ id: string }>('SELECT id FROM requirement_documents WHERE project_id = $1', [projectId]);
    const draft = await po.post(`/api/v1/projects/${projectId}/requirements`, { title: 'Sample shop', bodyMd: SAMPLE_REQUIREMENTS });
    const client = await infra.ownerPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM agent_runs WHERE id = $1 FOR UPDATE', [pm!.id]); // complete() holds the run…
      const submitting = po.post(`/api/v1/projects/${projectId}/requirements/${draft.body.revision}/submit`).then((r) => r);
      await sleep(500);
      await client.query('SELECT id FROM requirement_documents WHERE id = $1 FOR UPDATE', [doc!.id]); // …then the plan policy locks the document
      await client.query('COMMIT');
      expect((await submitting).status).toBe(200);
    } finally {
      client.release();
    }
    expect((await q<{ status: string }>('SELECT status FROM agent_runs WHERE id = $1', [pm!.id]))[0]!.status).toBe('CANCELLED');
  });

  it('a reaper retry of a PM run is cancelled when a newer revision is submitted', async () => {
    const projectId = await po.project();
    await po.submit(projectId);
    const [pm] = await po.runs(projectId);
    await claim(t, pm!.id);
    await q(`UPDATE agent_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [pm!.id]);
    const { retried } = await t.app.get(ReaperService).reap();
    expect(retried).toHaveLength(1);
    expect((await po.submit(projectId)).status).toBe(200);
    expect((await q<{ status: string }>('SELECT status FROM agent_runs WHERE id = $1', [retried[0]]))[0]!.status).toBe('CANCELLED');
  });
});

describe('architecture revisions and story order (review I3, I5)', () => {
  it('rejecting several ADRs of one proposal starts one revision that carries every note', async () => {
    const { projectId } = await planned(true);
    await runToCompletion(t, (await tlRuns(projectId, 'architecture'))[0]!.id, sampleArchitecture(), 'outputs/ArchitectureProposal@1');
    const [a, b] = await po.approvals(projectId, 'architecture');
    await po.post(`/api/v1/approvals/${a!.id}/reject`, { note: 'A: keep Postgres' });
    expect(await tlRuns(projectId, 'architecture')).toHaveLength(1); // B still awaits the PO
    await po.post(`/api/v1/approvals/${b!.id}/reject`, { note: 'B: no queue yet' });
    const runs = await tlRuns(projectId, 'architecture');
    expect(runs).toHaveLength(2);
    expect(String(runs[1]!.input.feedback)).toMatch(/A: keep Postgres[\s\S]*B: no queue yet/);
  });

  it("a story's tasks wait for the tasks of the stories it depends on", async () => {
    const { projectId } = await readyForBreakdown(po, { repositories: 1 });
    const [s1run] = await tlRuns(projectId, 'breakdown');
    await runToCompletion(t, s1run!.id, breakdownFor(s1run!.task_id!), 'outputs/TaskBreakdown@1');
    const s2run = (await tlRuns(projectId, 'breakdown'))[1]!; // S2 depends on S1
    await runToCompletion(t, s2run.id, breakdownFor(s2run.task_id!), 'outputs/TaskBreakdown@1');
    const s1 = await storyTasks(s1run!.task_id!);
    const s2 = await storyTasks(s2run.task_id!);
    expect(s1.map((x) => x.status)).toEqual(['READY', 'PLANNING', 'PLANNING']);
    expect(s2.map((x) => x.status)).toEqual(['PLANNING', 'PLANNING', 'PLANNING']); // S2's first task waits for S1's last
    expect(await q('SELECT depends_on_id FROM task_dependencies WHERE task_id = $1', [s2[0]!.id])).toEqual([{ depends_on_id: s1[2]!.id }]);
  });
});
