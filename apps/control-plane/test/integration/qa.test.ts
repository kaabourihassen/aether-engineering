import { DB, type Db } from '../../src/database/database.module.js';
import { type PrSnapshot, PullRequestSyncService } from '../../src/github/pull-request-sync.service.js';
import { insertQaReport } from '../../src/quality/qa.repo.js';
import { QaPolicy } from '../../src/quality/qa.policy.js';
import { drainGithubSync } from '../support/drain-queue.js';
import { claim, complete } from './runtime-sim.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { H, usePrHarness } from './pr-harness.js';

/** M5b (IN-94..IN-98): QA Engineer runs, their records, scripted reproduction and QA cycles. */
const h = usePrHarness();
const { q, deliver, taskRow, completedTask } = h;
const H2 = 'd'.repeat(40);
const SYS = { type: 'system' as const, component: 'test' };

async function openTask() {
  const done = await completedTask();
  await deliver();
  const [pr] = await q<{ id: string; number: number }>('SELECT id, number FROM pull_requests WHERE task_id = $1', [done.task.id]);
  return { ...done, pr: pr! };
}
const setStatus = (taskId: string, status: string) => q('UPDATE tasks SET status = $2 WHERE id = $1', [taskId, status]);
const move = async (taskId: string, to: string) =>
  h.t.app.get(WorkflowService).transition({ taskId, to: to as never, actor: SYS, expectedVersion: (await taskRow(taskId)).version });
async function qaReport(taskId: string, prId: string, runId: string, over: { verdict?: 'PASSED' | 'FAILED'; headSha?: string; verified?: boolean; bugs?: number; testRunId?: string } = {}) {
  return h.t.app.get<Db>(DB).transaction((tx) =>
    insertQaReport(tx, {
      taskId, pullRequestId: prId, runId, headSha: over.headSha ?? H, verdict: over.verdict ?? 'PASSED', report: {}, stale: false,
      allCriteriaVerified: over.verified ?? true,
      bugs: Array.from({ length: over.bugs ?? 0 }, (_, i) => ({ title: `bug ${i}`, severity: 'HIGH', body: {}, testRunId: over.testRunId ?? null })),
    }),
  );
}

describe('QA records and the qa fact (IN-94)', () => {
  it('a PASSED, verified QA report on the head is the qa fact: T13 passes from QA_IN_PROGRESS', async () => {
    const { task, pr, runId } = await openTask();
    await setStatus(task.id, 'QA_IN_PROGRESS');
    await qaReport(task.id, pr.id, runId);
    await move(task.id, 'QA_PASSED');
    expect((await taskRow(task.id)).status).toBe('QA_PASSED');
  });

  it("a QA report that is not verified refuses T13 'not every acceptance criterion has a verified test run'", async () => {
    const { task, pr, runId } = await openTask();
    await setStatus(task.id, 'QA_IN_PROGRESS');
    await qaReport(task.id, pr.id, runId, { verified: false });
    await expect(move(task.id, 'QA_PASSED')).rejects.toMatchObject({ detail: expect.stringContaining('not every acceptance criterion has a verified test run') });
  });

  it('FAILED with one bug passes T14 and increments qa_cycles', async () => {
    const { task, pr, runId, workspace } = await openTask();
    await setStatus(task.id, 'QA_IN_PROGRESS');
    const failing = await h.testRun(workspace.id, 'unit', H, 1);
    const { bugIds } = await qaReport(task.id, pr.id, runId, { verdict: 'FAILED', bugs: 1, testRunId: failing });
    expect(await q('SELECT test_run_id, status, reproduced FROM bug_reports WHERE id = $1', [bugIds[0]])).toEqual([{ test_run_id: failing, status: 'open', reproduced: null }]);
    await move(task.id, 'QA_FAILED');
    expect((await q<{ qa_cycles: number }>('SELECT qa_cycles FROM tasks WHERE id = $1', [task.id]))[0]!.qa_cycles).toBe(1);
  });

  it('T20 marks QA reports of the old head stale', async () => {
    const { task, pr, runId } = await openTask();
    const { id } = await qaReport(task.id, pr.id, runId);
    await setStatus(task.id, 'QA_PASSED');
    const snap: PrSnapshot = { state: 'open', merged: false, mergedSha: null, mergedBy: null, headSha: H2, draft: false, closedBy: null, githubUpdatedAt: null };
    await h.t.app.get(PullRequestSyncService).apply(pr.id, snap);
    await h.relay();
    expect(await q('SELECT stale FROM qa_reports WHERE id = $1', [id])).toEqual([{ stale: true }]);
  });
});

const REVIEW = 'outputs/ReviewReport@1';
const QA = 'outputs/QAReport@1';
interface Run { id: string; status: string; agent_key: string; input: Record<string, unknown>; error: { code?: string } | null }
const runsOf = (taskId: string, purpose: string) =>
  q<Run>('SELECT id, status, agent_key, input, error FROM agent_runs WHERE task_id = $1 AND purpose = $2 ORDER BY queued_at', [taskId, purpose]);

/** A task whose code review approved its PR head (M5a), with the QA run T8's runs.qa effect started. */
async function approvedTask() {
  const done = await openTask();
  await deliver(); // runs.review → review job → review run
  const [review] = await runsOf(done.task.id, 'review');
  const res = await complete(h.t, review!.id, await claim(h.t, review!.id), {
    pullRequestId: done.pr.id, headSha: H, outcome: 'APPROVED', summary: 'ok', criteriaAssessment: [], findings: [],
  }, REVIEW);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect((await taskRow(done.task.id)).status).toBe('REVIEW_APPROVED');
  await h.relay(); // runs.qa, review_post
  await drainGithubSync(h.t);
  const [qaRun] = await runsOf(done.task.id, 'qa');
  const [criterion] = await q<{ id: string }>('SELECT id FROM acceptance_criteria WHERE task_id = $1', [done.task.id]);
  return { ...done, qaRun: qaRun!, criterionId: criterion!.id };
}
const scenario = (criterionId: string, testRunId: string, status = 'pass') => ({
  criterionId, name: 'header row', steps: ['npm test'], expected: 'a header row', actual: status === 'pass' ? 'a header row' : 'none', status, testRunId,
});
const bug = (testRunId: string, over: Record<string, unknown> = {}) => ({
  title: 'no header row', severity: 'HIGH', headSha: H, sandboxImage: 'aether/sandbox-node:0.1.0', stepsToReproduce: ['npm test'],
  expected: 'a header row', actual: 'none', testRunId, ...over,
});
const qaOutput = (prId: string, over: Record<string, unknown> = {}) => ({
  pullRequestId: prId, headSha: H, verdict: 'PASSED', scenarios: [], regressions: [], flaky: [], bugReports: [], ...over,
});
async function finishQa(runId: string, token: string, output: Record<string, unknown>) {
  const res = await complete(h.t, runId, token, output, QA);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

describe('QA runs (IN-95, IN-96)', () => {
  it('REVIEW_APPROVED → one qa-engineer run with the PR head, the criteria and the workspace suites', async () => {
    const { task, pr, qaRun, workspace, criterionId } = await approvedTask();
    expect(qaRun).toMatchObject({ agent_key: 'qa-engineer', status: 'QUEUED' });
    expect(qaRun.input).toMatchObject({
      taskId: task.id, pullRequest: { id: pr.id, number: pr.number, headSha: H }, criteria: [{ id: criterionId, ref: 'AC1' }],
      workspace: { id: workspace.id, baseRef: 'main', suites: expect.arrayContaining(['unit']) }, context: { pr: { head_sha: H } },
    });
  });

  it('claiming it runs T12', async () => {
    const { task, qaRun } = await approvedTask();
    await claim(h.t, qaRun.id);
    expect((await taskRow(task.id)).status).toBe('QA_IN_PROGRESS');
  });

  it('PASSED with a passing run of its own on the head for every criterion → QA_PASSED, all_criteria_verified true', async () => {
    const { task, pr, qaRun, workspace, criterionId } = await approvedTask();
    const token = await claim(h.t, qaRun.id);
    const tr = await h.testRun(workspace.id, 'unit', H, 0, qaRun.id);
    await finishQa(qaRun.id, token, qaOutput(pr.id, { scenarios: [scenario(criterionId, tr)] }));
    expect((await taskRow(task.id)).status).toBe('QA_PASSED');
    expect(await q('SELECT verdict, head_sha, all_criteria_verified, stale FROM qa_reports WHERE task_id = $1', [task.id])).toEqual([
      { verdict: 'PASSED', head_sha: H, all_criteria_verified: true, stale: false },
    ]);
  });

  it('PASSED citing a run on another head → the run fails QA_REFUSED, nothing recorded, the task BLOCKED', async () => {
    const { task, pr, qaRun, workspace, criterionId } = await approvedTask();
    const token = await claim(h.t, qaRun.id);
    const tr = await h.testRun(workspace.id, 'unit', H2, 0, qaRun.id);
    await finishQa(qaRun.id, token, qaOutput(pr.id, { scenarios: [scenario(criterionId, tr)] }));
    expect((await runsOf(task.id, 'qa'))[0]).toMatchObject({ status: 'FAILED', error: { code: 'QA_REFUSED' } });
    expect(await q('SELECT 1 FROM qa_reports WHERE task_id = $1', [task.id])).toHaveLength(0);
    expect((await taskRow(task.id)).status).toBe('BLOCKED');
  });

  it("PASSED citing another run's test run (not its own) is not verified → QA_REFUSED", async () => {
    const { task, pr, qaRun, workspace, criterionId } = await approvedTask();
    const token = await claim(h.t, qaRun.id);
    const tr = await h.testRun(workspace.id, 'unit', H); // run by someone else, e.g. the developer
    await finishQa(qaRun.id, token, qaOutput(pr.id, { scenarios: [scenario(criterionId, tr)] }));
    expect((await runsOf(task.id, 'qa'))[0]).toMatchObject({ status: 'FAILED', error: { code: 'QA_REFUSED' } });
  });

  it('FAILED with a bug citing its own failing run on the head → QA_FAILED and one bug_reports row', async () => {
    const { task, pr, qaRun, workspace, criterionId } = await approvedTask();
    const token = await claim(h.t, qaRun.id);
    const tr = await h.testRun(workspace.id, 'unit', H, 1, qaRun.id);
    await finishQa(qaRun.id, token, qaOutput(pr.id, { verdict: 'FAILED', scenarios: [scenario(criterionId, tr, 'fail')], bugReports: [bug(tr)] }));
    expect((await taskRow(task.id)).status).toBe('QA_FAILED');
    expect(await q('SELECT title, severity, test_run_id FROM bug_reports WHERE task_id = $1', [task.id])).toEqual([{ title: 'no header row', severity: 'HIGH', test_run_id: tr }]);
  });

  it('FAILED with a bug citing a passing run → QA_EVIDENCE_INVALID', async () => {
    const { task, pr, qaRun, workspace } = await approvedTask();
    const token = await claim(h.t, qaRun.id);
    const tr = await h.testRun(workspace.id, 'unit', H, 0, qaRun.id);
    await finishQa(qaRun.id, token, qaOutput(pr.id, { verdict: 'FAILED', bugReports: [bug(tr)] }));
    expect((await runsOf(task.id, 'qa'))[0]).toMatchObject({ status: 'FAILED', error: { code: 'QA_EVIDENCE_INVALID' } });
    expect((await taskRow(task.id)).status).toBe('BLOCKED');
  });

  it('PASSED with a bug → QA_INCONSISTENT', async () => {
    const { task, pr, qaRun, workspace } = await approvedTask();
    const token = await claim(h.t, qaRun.id);
    const tr = await h.testRun(workspace.id, 'unit', H, 1, qaRun.id);
    await finishQa(qaRun.id, token, qaOutput(pr.id, { bugReports: [bug(tr)] }));
    expect((await runsOf(task.id, 'qa'))[0]).toMatchObject({ status: 'FAILED', error: { code: 'QA_INCONSISTENT' } });
  });

  it('the PR head moved → the report is stale and the task does not move', async () => {
    const { task, pr, qaRun, workspace, criterionId } = await approvedTask();
    const token = await claim(h.t, qaRun.id);
    const tr = await h.testRun(workspace.id, 'unit', H, 0, qaRun.id);
    await q('UPDATE pull_requests SET head_sha = $2 WHERE id = $1', [pr.id, H2]);
    await finishQa(qaRun.id, token, qaOutput(pr.id, { scenarios: [scenario(criterionId, tr)] }));
    expect(await q('SELECT stale FROM qa_reports WHERE task_id = $1', [task.id])).toEqual([{ stale: true }]);
    expect((await taskRow(task.id)).status).toBe('QA_IN_PROGRESS');
  });

  it('the runs.qa effect delivered twice → one run', async () => {
    const { task } = await approvedTask();
    await h.t.app.get(QaPolicy).startQa(task.id);
    await h.t.app.get(QaPolicy).startQa(task.id);
    expect(await runsOf(task.id, 'qa')).toHaveLength(1);
  });
});
