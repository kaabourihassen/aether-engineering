import { drainGithubSync } from '../support/drain-queue.js';
import { claim, complete } from './runtime-sim.js';
import { H, type usePrHarness } from './pr-harness.js';

/** Helpers that drive a task through code review and QA to its merge approval (M5d), shared by M5d and M6b tests. */
type Harness = ReturnType<typeof usePrHarness>;
export const REVIEW = 'outputs/ReviewReport@1';
export const QA = 'outputs/QAReport@1';
export const PLAIN_DIFF = "diff --git a/src/export.ts b/src/export.ts\n--- a/src/export.ts\n+++ b/src/export.ts\n@@ -1 +1,2 @@\n+export const csv = () => 'a,b';\n";

interface Run { id: string; status: string; input: Record<string, unknown> }
export const runsOf = (h: Harness, taskId: string, purpose: string) =>
  h.q<Run>('SELECT id, status, input FROM agent_runs WHERE task_id = $1 AND purpose = $2 ORDER BY queued_at', [taskId, purpose]);
export const mergeApprovals = (h: Harness, taskId: string) =>
  h.q<{ id: string; status: string; bound_sha: string; details: Record<string, unknown>; decided_by: string | null; mfa_verified: boolean }>(
    "SELECT id, status, bound_sha, details, decided_by, mfa_verified FROM approvals WHERE subject_id = $1 AND kind = 'merge' ORDER BY created_at", [taskId]);
export async function ok(h: Harness, runId: string, output: Record<string, unknown>, schema: string, token?: string) {
  const res = await complete(h.t, runId, token ?? (await claim(h.t, runId)), output, schema);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/** A task whose PR head H passed code review and QA (T13), before the outbox delivers T13's effect. */
export async function qaPassed(h: Harness) {
  const done = await h.completedTask();
  await h.deliver(); // ensure → T6
  const [pr] = await h.q<{ id: string; number: number }>('SELECT id, number FROM pull_requests WHERE task_id = $1', [done.task.id]);
  h.fake.diffs[`${done.repo.full}#${pr!.number}`] = PLAIN_DIFF;
  await h.deliver(); // runs.review → the review job
  const [review] = await runsOf(h, done.task.id, 'review');
  await ok(h, review!.id, { pullRequestId: pr!.id, headSha: H, outcome: 'APPROVED', summary: 'ok', criteriaAssessment: [], findings: [] }, REVIEW);
  await h.relay(); // runs.qa
  await drainGithubSync(h.t);
  const [qaRun] = await runsOf(h, done.task.id, 'qa');
  const token = await claim(h.t, qaRun!.id);
  const testRun = await h.testRun(done.workspace.id, 'unit', H, 0, qaRun!.id);
  const [criterion] = await h.q<{ id: string }>('SELECT id FROM acceptance_criteria WHERE task_id = $1', [done.task.id]);
  await ok(h, qaRun!.id, {
    pullRequestId: pr!.id, headSha: H, verdict: 'PASSED', regressions: [], flaky: [], bugReports: [],
    scenarios: [{ criterionId: criterion!.id, name: 'header', steps: ['npm test'], expected: 'a header', actual: 'a header', status: 'pass', testRunId: testRun }],
  }, QA, token);
  expect((await h.taskRow(done.task.id)).status).toBe('QA_PASSED');
  return { ...done, pr: pr!, reviewRun: review!, qaRun: qaRun! };
}
/** qaPassed, then T13's effect: the merge approval and T16. */
export async function awaitingApproval(h: Harness) {
  const f = await qaPassed(h);
  await h.relay();
  await drainGithubSync(h.t);
  const [approval] = await mergeApprovals(h, f.task.id);
  return { ...f, approval: approval! };
}
