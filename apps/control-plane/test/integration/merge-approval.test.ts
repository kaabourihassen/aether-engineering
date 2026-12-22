import { WorkflowHooks } from '../../src/workflow/policy-hooks.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { drainGithubSync } from '../support/drain-queue.js';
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
