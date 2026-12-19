/** Read models the dashboard needs (M2e Task 2, IN-43): plan progress, approval subjects, derived status, run accounting. */
import type { ArchitectureProposal, ProjectPlan, TaskBreakdown } from '@aether/contracts';
import { newId } from '../../src/common/ids.js';
import { bearer, createOwner, type Infra, login, startApp, startInfra, type TestApp, usage } from './harness.js';
import { fixture, Po, readyForBreakdown } from './planning-sim.js';
import { claim, runToCompletion } from './runtime-sim.js';

let infra: Infra;
let t: TestApp;
let po: Po;
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await infra.ownerPool.query(text, params)).rows as T[];
const tlRuns = async (projectId: string, purpose: string) => (await po.runs(projectId, 'tech-lead')).filter((r) => r.purpose === purpose);
const plans = async (projectId: string) => (await po.agent.get(`/api/v1/projects/${projectId}/plans`)).body.items as Record<string, unknown>[];

async function failRun(runId: string) {
  const token = await claim(t, runId);
  await t.http.post(`/internal/v1/runs/${runId}/fail`).set(bearer(token)).send({ workerId: 'sim', error: { class: 'FATAL', code: 'LLM_DOWN', message: 'down' } });
}

async function planned(): Promise<{ projectId: string; approvalId: string }> {
  const projectId = await po.project();
  await po.submit(projectId);
  await runToCompletion(t, (await po.runs(projectId))[0]!.id, fixture<ProjectPlan>('ProjectPlan.sample-shop') as never, 'outputs/ProjectPlan@1');
  return { projectId, approvalId: (await po.approvals(projectId, 'plan'))[0]!.id };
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

describe('read models for the dashboard (IN-43)', () => {
  it('lists plans with progress and canResume', async () => {
    const { projectId, approvalId } = await planned();
    expect(await plans(projectId)).toEqual([
      expect.objectContaining({ status: 'pending', approvalId, epics: 2, stories: 6, storiesBrokenDown: 0, architecture: 'none', tlRunning: false, canResume: false, lastFailure: null }),
    ]);

    await po.post(`/api/v1/approvals/${approvalId}/approve`);
    expect((await plans(projectId))[0]).toMatchObject({ status: 'approved', architecture: 'running', tlRunning: true, canResume: false });

    for (let i = 0; i < 3; i++) await failRun((await tlRuns(projectId, 'architecture'))[i]!.id);
    const [stopped] = await plans(projectId);
    expect(stopped).toMatchObject({ architecture: 'failed', tlRunning: false, canResume: true, lastFailure: { action: 'architecture.failed' } });

    expect((await po.post(`/api/v1/projects/${projectId}/plans/${stopped!.id as string}/resume`)).status).toBe(200);
    expect((await plans(projectId))[0]).toMatchObject({ architecture: 'running', canResume: false, lastFailure: null });
  });

  it('lists plans awaiting ADRs, then accepted', async () => {
    const { projectId, approvalId } = await planned();
    await po.post(`/api/v1/approvals/${approvalId}/approve`);
    await runToCompletion(t, (await tlRuns(projectId, 'architecture'))[0]!.id, fixture<ArchitectureProposal>('ArchitectureProposal.sample-shop') as never, 'outputs/ArchitectureProposal@1');
    expect((await plans(projectId))[0]).toMatchObject({ architecture: 'awaiting_adrs', pendingAdrs: 2, canResume: false });
    for (const a of await po.approvals(projectId, 'architecture')) await po.post(`/api/v1/approvals/${a.id}/approve`);
    expect((await plans(projectId))[0]).toMatchObject({ architecture: 'accepted', pendingAdrs: 0, tlRunning: true, canResume: false });
  });

  it('returns an approval with its subject', async () => {
    const { projectId, approvalId } = await planned();
    const plan = await po.agent.get(`/api/v1/approvals/${approvalId}`);
    expect(plan.status).toBe(200);
    expect(plan.body.subject).toMatchObject({ type: 'project_plan', status: 'pending' });
    expect(plan.body.subject.plan.epics).toHaveLength(2);

    await po.post(`/api/v1/approvals/${approvalId}/approve`);
    await runToCompletion(t, (await tlRuns(projectId, 'architecture'))[0]!.id, fixture<ArchitectureProposal>('ArchitectureProposal.sample-shop') as never, 'outputs/ArchitectureProposal@1');
    const [adr] = await po.approvals(projectId, 'architecture');
    const res = await po.agent.get(`/api/v1/approvals/${adr!.id}`);
    expect(res.body.subject).toMatchObject({ type: 'memory_document', kind: 'adr', status: 'proposed' });
    expect(res.body.subject.bodyMd).toMatch(/^# ADR:/);
  });

  it('derives epic and story status on the board', async () => {
    const { projectId } = await readyForBreakdown(po, { repositories: 1 });
    const [first] = await tlRuns(projectId, 'breakdown');
    const s1 = first!.task_id!;
    await runToCompletion(t, first!.id, { ...fixture<TaskBreakdown>('TaskBreakdown.sample-shop'), storyId: s1 }, 'outputs/TaskBreakdown@1');
    const board = async () => {
      const res = await po.agent.get(`/api/v1/projects/${projectId}/tasks`);
      const items: { id: string; kind: string; title: string; parentId: string | null; derivedStatus: string | null }[] = res.body.items;
      return { items, byId: new Map(items.map((i) => [i.id, i])) };
    };
    const first_ = await board();
    const items = first_.items;
    let byId = first_.byId;
    const e1 = byId.get(byId.get(s1)!.parentId!)!;
    const s2 = items.find((i) => i.kind === 'story' && i.parentId === e1.id && i.id !== s1)!;
    // Doc 12: children that are only PLANNING/READY have not started.
    expect([byId.get(s1)!.derivedStatus, s2.derivedStatus, e1.derivedStatus]).toEqual(['PLANNED', 'PLANNED', 'PLANNED']);
    expect(items.filter((i) => i.kind === 'task').every((i) => i.derivedStatus === null)).toBe(true);

    const [task] = await q<{ id: string }>("SELECT id FROM tasks WHERE parent_id = $1 AND kind = 'task' LIMIT 1", [s1]);
    await q("UPDATE tasks SET status = 'IN_PROGRESS' WHERE id = $1", [task!.id]);
    byId = (await board()).byId;
    expect([byId.get(s1)!.derivedStatus, byId.get(s2.id)!.derivedStatus, byId.get(e1.id)!.derivedStatus]).toEqual(['IN_PROGRESS', 'PLANNED', 'IN_PROGRESS']);
  });

  it('filters runs and shows LLM accounting', async () => {
    const { projectId, approvalId } = await planned();
    await po.post(`/api/v1/approvals/${approvalId}/approve`);
    const [arch] = await tlRuns(projectId, 'architecture');
    const tl = (await po.agent.get(`/api/v1/runs?projectId=${projectId}&agentKey=tech-lead`)).body.items as { id: string; projectId: string; agentKey: string }[];
    expect(tl.map((r) => r.id)).toEqual([arch!.id]);
    expect((await po.agent.get(`/api/v1/runs?projectId=${projectId}&status=SUCCEEDED`)).body.items).toHaveLength(1); // the PM run
    expect((await po.agent.get(`/api/v1/runs?projectId=${projectId}&status=FAILED`)).body.items).toHaveLength(0);

    const token = await claim(t, arch!.id);
    const call = (model: string) => ({
      eventId: newId(), at: new Date().toISOString(), step: 1, type: 'llm_call', model,
      usage: { ...usage(), inputTokens: 1000, outputTokens: 200, cachedInputTokens: 0, cacheWriteTokens: 0, costUsd: 0, llmCalls: 1 }, latencyMs: 900, stopReason: 'end_turn',
    });
    expect((await t.http.post(`/internal/v1/runs/${arch!.id}/events`).set(bearer(token)).send({ events: [call('claude-opus-5-5'), call('claude-sonnet-5-5')] })).status).toBe(202);
    const detail = (await po.agent.get(`/api/v1/runs/${arch!.id}`)).body;
    expect(detail.llmCallDetails.map((c: { model: string }) => c.model).sort()).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
    expect(typeof detail.llmCallDetails[0].costUsd).toBe('number');
    expect(typeof detail.llmCalls).toBe('number'); // the inherited count (set at completion), not the list
    expect(detail.promptVersion.promptSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(detail.promptVersion.agentVersion).toBe(detail.agentVersion);
  });
});
