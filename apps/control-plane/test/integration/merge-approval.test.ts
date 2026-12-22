import { totp } from '../../src/auth/totp.js';
import { type PrSnapshot, PullRequestSyncService } from '../../src/github/pull-request-sync.service.js';
import { WorkflowHooks } from '../../src/workflow/policy-hooks.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { drainGithubSync } from '../support/drain-queue.js';
import { login } from './harness.js';
import { claim, complete } from './runtime-sim.js';
import { H, usePrHarness } from './pr-harness.js';

/** M5d (IN-107..IN-110, M5 AC 6, AC 7): SHA-bound merge approvals, decided by the PO with TOTP. */
const h = usePrHarness();
const { q, deliver, taskRow, completedTask } = h;
const REVIEW = 'outputs/ReviewReport@1';
const QA = 'outputs/QAReport@1';
const PLAIN_DIFF = "diff --git a/src/export.ts b/src/export.ts\n--- a/src/export.ts\n+++ b/src/export.ts\n@@ -1 +1,2 @@\n+export const csv = () => 'a,b';\n";

interface Run { id: string; status: string; input: Record<string, unknown> }
const runsOf = (taskId: string, purpose: string) =>
  q<Run>('SELECT id, status, input FROM agent_runs WHERE task_id = $1 AND purpose = $2 ORDER BY queued_at', [taskId, purpose]);
const mergeApprovals = (taskId: string) =>
  q<{ id: string; status: string; bound_sha: string; details: Record<string, unknown>; decided_by: string | null; mfa_verified: boolean }>(
    "SELECT id, status, bound_sha, details, decided_by, mfa_verified FROM approvals WHERE subject_id = $1 AND kind = 'merge' ORDER BY created_at", [taskId]);
async function ok(runId: string, output: Record<string, unknown>, schema: string, token?: string) {
  const res = await complete(h.t, runId, token ?? (await claim(h.t, runId)), output, schema);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/** A task whose PR head H passed code review and QA (T13), before the outbox delivers T13's effect. */
async function qaPassed() {
  const done = await completedTask();
  await deliver(); // ensure → T6
  const [pr] = await q<{ id: string; number: number }>('SELECT id, number FROM pull_requests WHERE task_id = $1', [done.task.id]);
  h.fake.diffs[`${done.repo.full}#${pr!.number}`] = PLAIN_DIFF;
  await deliver(); // runs.review → the review job
  const [review] = await runsOf(done.task.id, 'review');
  await ok(review!.id, { pullRequestId: pr!.id, headSha: H, outcome: 'APPROVED', summary: 'ok', criteriaAssessment: [], findings: [] }, REVIEW);
  await h.relay(); // runs.qa
  await drainGithubSync(h.t);
  const [qaRun] = await runsOf(done.task.id, 'qa');
  const token = await claim(h.t, qaRun!.id);
  const testRun = await h.testRun(done.workspace.id, 'unit', H, 0, qaRun!.id);
  const [criterion] = await q<{ id: string }>('SELECT id FROM acceptance_criteria WHERE task_id = $1', [done.task.id]);
  await ok(qaRun!.id, {
    pullRequestId: pr!.id, headSha: H, verdict: 'PASSED', regressions: [], flaky: [], bugReports: [],
    scenarios: [{ criterionId: criterion!.id, name: 'header', steps: ['npm test'], expected: 'a header', actual: 'a header', status: 'pass', testRunId: testRun }],
  }, QA, token);
  expect((await taskRow(done.task.id)).status).toBe('QA_PASSED');
  return { ...done, pr: pr!, reviewRun: review!, qaRun: qaRun! };
}
/** qaPassed, then T13's effect: the merge approval and T16. */
async function awaitingApproval() {
  const f = await qaPassed();
  await h.relay();
  await drainGithubSync(h.t);
  const [approval] = await mergeApprovals(f.task.id);
  return { ...f, approval: approval! };
}

describe('the merge approval request (IN-107; doc 12 T13, T16)', () => {
  it('QA passing asks the PO for one merge approval bound to the head, with the evidence, and the task awaits it', async () => {
    const f = await awaitingApproval();
    expect(await mergeApprovals(f.task.id)).toHaveLength(1);
    expect(f.approval).toMatchObject({ status: 'pending', bound_sha: H, decided_by: null });
    expect(f.approval.details).toMatchObject({
      pullRequest: { id: f.pr.id, number: f.pr.number, headSha: H, url: expect.stringContaining(`/pull/${f.pr.number}`) },
      review: { outcome: 'APPROVED' }, qa: { verdict: 'PASSED' }, security: null, riskFlags: [], costUsd: expect.any(Number),
    });
    expect((await taskRow(f.task.id)).status).toBe('AWAITING_HUMAN_APPROVAL');
    const [t16] = await q<{ evidence: { type: string; id: string }[] }>(
      "SELECT evidence FROM task_transitions WHERE task_id = $1 AND to_status = 'AWAITING_HUMAN_APPROVAL'", [f.task.id]);
    expect(t16!.evidence).toContainEqual({ type: 'approval', id: f.approval.id });
  });

  it('a replayed request creates no second approval', async () => {
    const f = await awaitingApproval();
    await h.t.app.get(WorkflowHooks).effect('approvals.request_merge', { taskId: f.task.id });
    expect(await mergeApprovals(f.task.id)).toHaveLength(1);
    expect((await taskRow(f.task.id)).status).toBe('AWAITING_HUMAN_APPROVAL');
  });

  it('a task blocked before the request gets it when restored into QA_PASSED (T22)', async () => {
    const f = await qaPassed();
    const wf = h.t.app.get(WorkflowService);
    await wf.transition({ taskId: f.task.id, to: 'BLOCKED', actor: h.po, expectedVersion: (await taskRow(f.task.id)).version, reason: 'hold' });
    await h.relay(); // T13's effect finds the task blocked: nothing
    expect(await mergeApprovals(f.task.id)).toHaveLength(0);
    await wf.transition({ taskId: f.task.id, to: 'QA_PASSED', actor: h.po, expectedVersion: (await taskRow(f.task.id)).version });
    await h.relay();
    expect(await mergeApprovals(f.task.id)).toHaveLength(1);
    expect((await taskRow(f.task.id)).status).toBe('AWAITING_HUMAN_APPROVAL');
  });
});

const H2 = 'b'.repeat(40);
const snap = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  state: 'open', merged: false, mergedSha: null, mergedBy: null, headSha: H, draft: false, closedBy: null, githubUpdatedAt: null, ...over,
});
/** GitHub reports the pull request merged at `head` (the PO merges on GitHub, doc 12 §5.3). */
async function mergeOnGithub(prId: string, head = H) {
  await h.t.app.get(PullRequestSyncService).apply(prId, snap({ state: 'closed', merged: true, mergedSha: 'f'.repeat(40), mergedBy: 'po', closedBy: 'po', headSha: head }));
  await h.relay();
}
let po: Awaited<ReturnType<typeof login>>;
let secret = '';
const decide = (id: string, decision: 'approve' | 'reject', body: Record<string, unknown> = {}) =>
  po.agent.post(`/api/v1/approvals/${id}/${decision}`).set('x-csrf-token', po.csrf).send(body);
/** Enrols the PO's TOTP once (the first test checks the unenrolled refusal before it). */
async function enrolled() {
  if (secret) return;
  secret = (await po.agent.post('/api/v1/auth/totp/enroll').set('x-csrf-token', po.csrf)).body.secret as string;
  expect((await po.agent.post('/api/v1/auth/totp/verify').set('x-csrf-token', po.csrf).send({ code: totp(secret) })).status).toBe(204);
}
const approve = async (id: string) => {
  await enrolled();
  return decide(id, 'approve', { totpCode: totp(secret) });
};

describe('deciding a merge approval (IN-108; M5 AC 6)', () => {
  beforeAll(async () => {
    po = await login(h.t);
  });

  it('needs TOTP: an unenrolled PO, a missing code and a wrong code are refused; a fresh code approves it', async () => {
    const f = await awaitingApproval();
    if (!secret) expect((await decide(f.approval.id, 'approve')).body).toMatchObject({ code: 'MFA_REQUIRED' });
    await enrolled();
    expect((await decide(f.approval.id, 'approve')).status).toBe(401);
    expect((await decide(f.approval.id, 'approve', { totpCode: totp(secret) === '000000' ? '111111' : '000000' })).status).toBe(401);
    expect((await mergeApprovals(f.task.id))[0]).toMatchObject({ status: 'pending' });
    const res = await approve(f.approval.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await mergeApprovals(f.task.id))[0]).toMatchObject({ status: 'approved', decided_by: po.user.id, mfa_verified: true });
    expect((await taskRow(f.task.id)).status).toBe('AWAITING_HUMAN_APPROVAL'); // the PO merges on GitHub (doc 12 §5)
  });

  it('GitHub merging the approved SHA → MERGED (T17, with the approval as evidence), then DONE', async () => {
    const f = await awaitingApproval();
    expect((await approve(f.approval.id)).status).toBe(200);
    await mergeOnGithub(f.pr.id);
    expect((await taskRow(f.task.id)).status).toBe('DONE');
    const [t17] = await q<{ evidence: { type: string; id: string }[] }>("SELECT evidence FROM task_transitions WHERE task_id = $1 AND to_status = 'MERGED'", [f.task.id]);
    expect(t17!.evidence).toContainEqual({ type: 'approval', id: f.approval.id });
  });

  it('an approval is invalid once the PR head changed: T20 supersedes it, and a merge of the new head never reaches MERGED', async () => {
    const f = await awaitingApproval();
    expect((await approve(f.approval.id)).status).toBe(200);
    await h.t.app.get(PullRequestSyncService).apply(f.pr.id, snap({ headSha: H2 }));
    await h.relay();
    expect((await mergeApprovals(f.task.id))[0]).toMatchObject({ status: 'superseded' });
    expect((await taskRow(f.task.id)).status).toBe('IN_REVIEW');
    await mergeOnGithub(f.pr.id, H2);
    const t = await taskRow(f.task.id);
    expect(t).toMatchObject({ status: 'BLOCKED' });
    expect(String(t.blocked_reason)).toContain('MERGED_WITHOUT_AETHER_APPROVAL');
    expect(await q("SELECT 1 FROM task_transitions WHERE task_id = $1 AND to_status = 'MERGED'", [f.task.id])).toHaveLength(0);
  });

  it('approving after the head moved, before T20 ran, is 409 STALE_APPROVAL and supersedes the approval', async () => {
    const f = await awaitingApproval();
    await q('UPDATE pull_requests SET head_sha = $2 WHERE id = $1', [f.pr.id, H2]);
    const res = await approve(f.approval.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('STALE_APPROVAL');
    expect((await mergeApprovals(f.task.id))[0]).toMatchObject({ status: 'superseded', decided_by: null });
  });

  it('a rejection needs a note; it sends the task back to the same developer with the note (T18)', async () => {
    const f = await awaitingApproval();
    await enrolled();
    expect((await decide(f.approval.id, 'reject', { totpCode: totp(secret) })).status).toBe(400);
    const res = await decide(f.approval.id, 'reject', { totpCode: totp(secret), note: 'Use streaming for large exports.' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await h.relay();
    expect(await q("SELECT 1 FROM task_transitions WHERE task_id = $1 AND to_status = 'CHANGES_REQUESTED'", [f.task.id])).toHaveLength(1);
    expect((await taskRow(f.task.id)).status).toBe('IN_PROGRESS');
    const dev = await runsOf(f.task.id, 'implementation');
    expect(dev).toHaveLength(2);
    expect(dev[1]!.input).toMatchObject({ mergeRejection: { note: 'Use streaming for large exports.', headSha: H } });
  });

  it('a developer cycle that ends on the head the PO declined fails NO_CHANGES_SINCE_REVIEW', async () => {
    const f = await awaitingApproval();
    await enrolled();
    expect((await decide(f.approval.id, 'reject', { totpCode: totp(secret), note: 'Not like this.' })).status).toBe(200);
    await h.relay();
    const [dev] = await q<{ id: string }>("SELECT id FROM agent_runs WHERE task_id = $1 AND purpose = 'implementation' AND status = 'QUEUED'", [f.task.id]);
    h.setHead(f.workspace.id, H);
    const token = await claim(h.t, dev!.id);
    await h.testRun(f.workspace.id, 'unit', H);
    const [ws] = await q<{ branch: string }>('SELECT branch FROM workspaces WHERE id = $1', [f.workspace.id]);
    const [criterion] = await q<{ id: string }>('SELECT id FROM acceptance_criteria WHERE task_id = $1', [f.task.id]);
    await ok(dev!.id, {
      taskId: f.task.id, branch: ws!.branch, headSha: H, objective: 'x', summary: 'x', filesChanged: [], technicalDecisions: [], testsExecuted: [],
      acceptanceCriteria: [{ criterionId: criterion!.id, status: 'met', evidence: 'x' }], addressedFindings: [], knownLimitations: [], newDependencies: [],
    }, 'outputs/ImplementationReport@1', token);
    const [run] = await q<{ status: string; error: { code?: string } }>('SELECT status, error FROM agent_runs WHERE id = $1', [dev!.id]);
    expect(run).toMatchObject({ status: 'FAILED', error: { code: 'NO_CHANGES_SINCE_REVIEW' } });
  });
});
