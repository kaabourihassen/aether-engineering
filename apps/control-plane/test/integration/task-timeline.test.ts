import { randomUUID } from 'node:crypto';
import { bearer, login } from './harness.js';
import { H, usePrHarness } from './pr-harness.js';
import { awaitingApproval } from './quality-sim.js';

/** M6b (IN-117): the task timeline and the project's agent communication history. */
const h = usePrHarness();
const { q } = h;
type Item = { id: string; at: string; kind: string; actor: Record<string, unknown> | null; summary: string; details: Record<string, unknown> };
let po: Awaited<ReturnType<typeof login>>;
const timeline = async (taskId: string) => {
  po ??= await login(h.t);
  const res = await po.agent.get(`/api/v1/tasks/${taskId}/timeline`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.items as Item[];
};

describe('the task timeline (M6b)', () => {
  it('the timeline of a task awaiting merge approval shows its whole history in order', async () => {
    const f = await awaitingApproval(h);
    const items = await timeline(f.task.id);
    const at = (pred: (i: Item) => boolean) => {
      const i = items.findIndex(pred);
      expect(i, JSON.stringify(items.map((x) => x.summary))).toBeGreaterThanOrEqual(0);
      return i;
    };
    const order = [
      at((i) => i.kind === 'transition' && i.details.from === 'CREATED' && i.details.to === 'PLANNING'),
      at((i) => i.kind === 'run' && i.details.purpose === 'implementation'),
      // the first push is recorded with the PR it opens (same moment), so the two are not ordered against each other
      Math.max(at((i) => i.kind === 'commit' && i.details.sha === H), at((i) => i.kind === 'pull_request' && i.details.event === 'opened')),
      at((i) => i.kind === 'review' && i.details.outcome === 'APPROVED'),
      at((i) => i.kind === 'qa_report' && i.details.verdict === 'PASSED'),
      at((i) => i.kind === 'approval_requested' && i.details.kind === 'merge'),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(items[0]).toMatchObject({ kind: 'transition', summary: 'CREATED → PLANNING' });
    const times = items.map((i) => Date.parse(i.at));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
  });

  it("handoffs and escalations appear on the timeline and in the project's communications; malformed entries are skipped", async () => {
    const f = await h.completedTask();
    await q(
      `UPDATE agent_runs SET handoffs = $2::jsonb, escalations = $3::jsonb WHERE id = $1`,
      [
        f.runId,
        JSON.stringify([{ toRole: 'qa', summary: 'ready for QA', details: 'run npm test' }, 'junk', { toRole: 'qa' }]),
        JSON.stringify([{ severity: 'blocking', audience: 'product-owner', question: 'Which currency?', context: 'EUR or USD', options: ['EUR', 'USD'] }, 42]),
      ],
    );
    const items = await timeline(f.task.id);
    const handoffs = items.filter((i) => i.kind === 'handoff');
    const escalations = items.filter((i) => i.kind === 'escalation');
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]).toMatchObject({ summary: 'ready for QA', actor: { type: 'agent', agent: expect.any(String), runId: f.runId }, details: { runId: f.runId, toRole: 'qa', details: 'run npm test' } });
    expect(escalations).toHaveLength(1);
    expect(escalations[0]).toMatchObject({ summary: 'Which currency?', details: { severity: 'blocking', audience: 'product-owner', options: ['EUR', 'USD'] } });

    const projectId = f.task.projectId;
    const comms = await po.agent.get(`/api/v1/projects/${projectId}/communications`);
    expect(comms.status, JSON.stringify(comms.body)).toBe(200);
    expect(comms.body.items).toHaveLength(2);
    for (const c of comms.body.items) expect(c).toMatchObject({ runId: f.runId, taskId: f.task.id, taskKey: f.task.key, agentKey: expect.any(String) });
    const onlyEsc = await po.agent.get(`/api/v1/projects/${projectId}/communications?kind=escalation`);
    expect(onlyEsc.body.items.map((c: Item) => c.kind)).toEqual(['escalation']);
    await po.agent.get(`/api/v1/projects/${projectId}/communications?kind=nope`).expect(400);
  });

  it('final review: a run whose handoffs are not an array does not break the communications', async () => {
    const f = await h.completedTask();
    await q(`UPDATE agent_runs SET handoffs = '{}'::jsonb, escalations = '"x"'::jsonb WHERE id = $1`, [f.runId]);
    po ??= await login(h.t);
    const res = await po.agent.get(`/api/v1/projects/${f.task.projectId}/communications`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.items).toEqual([]);
    expect((await timeline(f.task.id)).filter((i) => i.kind === 'handoff' || i.kind === 'escalation')).toEqual([]);
  });

  it('same-instant events keep a stable order', async () => {
    const f = await h.completedTask();
    const when = '2020-01-01T00:00:00.000Z';
    await q('UPDATE agent_runs SET queued_at = $2 WHERE id = $1', [f.runId, when]);
    for (const v of [1000, 1001]) {
      await q(
        `INSERT INTO task_transitions (id, task_id, from_status, to_status, actor, task_version, occurred_at) VALUES ($1, $2, 'READY', 'READY', '{"type":"system","component":"test"}', $3, $4)`,
        [randomUUID(), f.task.id, v, when],
      );
    }
    const first = await timeline(f.task.id);
    const second = await timeline(f.task.id);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.slice(0, 3).map((i) => i.kind)).toEqual(['transition', 'transition', 'run']);
  });

  it('unknown task or project → 404; not a uuid → 400; an agent token → 401', async () => {
    po ??= await login(h.t);
    await po.agent.get(`/api/v1/tasks/${randomUUID()}/timeline`).expect(404);
    await po.agent.get(`/api/v1/projects/${randomUUID()}/communications`).expect(404);
    await po.agent.get('/api/v1/tasks/nope/timeline').expect(400);
    const token = Object.values(h.t.config.serviceTokens)[0]!;
    await h.t.http.get(`/api/v1/tasks/${randomUUID()}/timeline`).set(bearer(token)).expect(401);
  });
});
