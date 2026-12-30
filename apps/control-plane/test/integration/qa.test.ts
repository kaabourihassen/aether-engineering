import { DB, type Db } from '../../src/database/database.module.js';
import { type PrSnapshot, PullRequestSyncService } from '../../src/github/pull-request-sync.service.js';
import { insertQaReport } from '../../src/quality/qa.repo.js';
import { QaPolicy } from '../../src/quality/qa.policy.js';
import { drainGithubSync } from '../support/drain-queue.js';
import { claim, complete } from './runtime-sim.js';
import { bearer, usage } from './harness.js';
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
      productOwnerNotes: [], // IN-144: the PO's notes on the task (an unblock asking QA again, say) reach QA too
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

  it('IN-160: a passing file-check of its own on the head is evidence for a criterion about a file', async () => {
    const { task, pr, qaRun, workspace, criterionId } = await approvedTask();
    const token = await claim(h.t, qaRun.id);
    const tr = await h.testRun(workspace.id, 'file-check', H, 0, qaRun.id);
    await q('UPDATE test_runs SET argv = $2, fresh_install = false WHERE id = $1', [tr, ['file-check', '.env.example', '--contains', 'DATABASE_URL=<']]);
    await finishQa(qaRun.id, token, qaOutput(pr.id, { scenarios: [scenario(criterionId, tr)] }));
    expect((await taskRow(task.id)).status).toBe('QA_PASSED');
    expect(await q('SELECT all_criteria_verified FROM qa_reports WHERE task_id = $1', [task.id])).toEqual([{ all_criteria_verified: true }]);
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

  it('FAILED with no bug but a criterion QA could not verify blocks the task for a PO decision, naming it (IN-145)', async () => {
    const { task, pr, qaRun, workspace, criterionId } = await approvedTask();
    const token = await claim(h.t, qaRun.id);
    const tr = await h.testRun(workspace.id, 'unit', H, 0, qaRun.id);
    const unverifiable = { ...scenario(criterionId, tr, 'blocked'), name: 'AC-1 PR links the ADR approval' };
    await finishQa(qaRun.id, token, qaOutput(pr.id, { verdict: 'FAILED', scenarios: [unverifiable] }));
    const [run] = await runsOf(task.id, 'qa');
    expect(run).toMatchObject({ status: 'FAILED', error: { code: 'QA_NEEDS_DECISION' } });
    expect((run!.error as { message: string }).message).toContain('AC-1 PR links the ADR approval');
    expect(await taskRow(task.id)).toMatchObject({ status: 'BLOCKED' });
    expect((await taskRow(task.id)).blocked_reason).toContain('QA_NEEDS_DECISION');
  });

  it('PASSED citing a notApplicable run (a suite whose required file is absent) is not verified → QA_REFUSED (IN-148)', async () => {
    const { task, pr, qaRun, workspace, criterionId } = await approvedTask();
    const token = await claim(h.t, qaRun.id);
    const tr = await h.testRun(workspace.id, 'unit', H, 0, qaRun.id);
    await q(`UPDATE test_runs SET record = '{"notApplicable": true}' WHERE id = $1`, [tr]);
    await finishQa(qaRun.id, token, qaOutput(pr.id, { scenarios: [scenario(criterionId, tr)] }));
    expect((await runsOf(task.id, 'qa'))[0]).toMatchObject({ status: 'FAILED', error: { code: 'QA_REFUSED' } });
  });

  it("QA's input carries the pull request's description as the platform wrote it (IN-155)", async () => {
    const { pr, qaRun } = await approvedTask();
    const written = h.fake.pulls.find((p) => p.number === pr.number)!.body;
    expect(written.length).toBeGreaterThan(0);
    expect(qaRun.input).toMatchObject({ pullRequest: { id: pr.id, number: pr.number, body: written } });
  });

  it("QA's input carries the project's approved architecture decisions (IN-145)", async () => {
    const { qaRun } = await approvedTask();
    expect(qaRun.input).toHaveProperty('approvedArchitectureDecisions');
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

const REPRO = 'outputs/BugReproductionReport@1';
/** A task whose QA run failed with one bug citing its own failing run on H; returns the bug and the report. */
async function failedQa(suite = 'unit', argv?: string[]) {
  const t = await approvedTask();
  const token = await claim(h.t, t.qaRun.id);
  const tr = await h.testRun(t.workspace.id, suite, H, 1, t.qaRun.id);
  if (argv) await q('UPDATE test_runs SET argv = $2 WHERE id = $1', [tr, argv]);
  await finishQa(t.qaRun.id, token, qaOutput(t.pr.id, { verdict: 'FAILED', scenarios: [scenario(t.criterionId, tr, 'fail')], bugReports: [bug(tr)] }));
  expect((await taskRow(t.task.id)).status).toBe('QA_FAILED');
  const [b] = await q<{ id: string; qa_report_id: string }>('SELECT id, qa_report_id FROM bug_reports WHERE task_id = $1', [t.task.id]);
  await h.relay(); // quality.reproduce → the reproducer run
  const [repro] = await runsOf(t.task.id, 'reproduction');
  return { ...t, bugId: b!.id, qaReportId: b!.qa_report_id, repro: repro! };
}
/** The reproducer re-ran the suite and the re-run exited `exitCode`. */
async function reproduce(f: Awaited<ReturnType<typeof failedQa>>, exitCode: number) {
  const token = await claim(h.t, f.repro.id);
  const tr = await h.testRun(f.workspace.id, 'unit', H, exitCode, f.repro.id);
  const res = await complete(h.t, f.repro.id, token, { qaReportId: f.qaReportId, results: [{ bugId: f.bugId, testRunId: tr }] }, REPRO);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await h.relay(); // quality.qa_failed → T15
  return tr;
}
const devRuns = (taskId: string) => runsOf(taskId, 'implementation');

/** The developer's next implementation run, completed with a green suite on `sha`. */
async function finishDev(taskId: string, workspaceId: string, sha: string) {
  const runs = (await devRuns(taskId)).filter((r) => r.status === 'QUEUED');
  expect(runs).toHaveLength(1);
  h.setHead(workspaceId, sha);
  const token = await claim(h.t, runs[0]!.id);
  await h.testRun(workspaceId, 'unit', sha);
  const [ws] = await q<{ branch: string }>('SELECT branch FROM workspaces WHERE id = $1', [workspaceId]);
  const [criterion] = await q<{ id: string }>('SELECT id FROM acceptance_criteria WHERE task_id = $1', [taskId]);
  await complete(h.t, runs[0]!.id, token, {
    taskId, branch: ws!.branch, headSha: sha, objective: 'Fix the bug', summary: 'Adds the header row', filesChanged: [{ path: 'src/export.ts', changeType: 'modified', purpose: 'header' }],
    technicalDecisions: [], testsExecuted: [], acceptanceCriteria: [{ criterionId: criterion!.id, status: 'met', evidence: 'export.spec.ts' }],
    addressedFindings: [], knownLimitations: [], newDependencies: [],
  }, 'outputs/ImplementationReport@1');
  return runs[0]!;
}

describe('scripted reproduction and QA cycles (IN-97, IN-98)', () => {
  it("QA_FAILED → one bug-reproducer run with each bug's suite and head; the effect twice → one run", async () => {
    const f = await failedQa();
    expect(f.repro).toMatchObject({ agent_key: 'bug-reproducer', status: 'QUEUED' });
    expect(f.repro.input).toMatchObject({ qaReportId: f.qaReportId, workspace: { id: f.workspace.id }, bugs: [{ bugId: f.bugId, suite: 'unit', headSha: H }] });
    await h.t.app.get(QaPolicy).startReproduction(f.qaReportId);
    expect(await runsOf(f.task.id, 'reproduction')).toHaveLength(1);
  });

  it('IN-160: a bug citing a failing file-check goes to the reproducer with the file and the text to check again', async () => {
    const f = await failedQa('file-check', ['file-check', '.env.example', '--contains', 'DATABASE_URL=<']);
    expect(f.repro.input).toMatchObject({
      bugs: [{ bugId: f.bugId, suite: 'file-check', headSha: H, fileCheck: { path: '.env.example', contains: 'DATABASE_URL=<' } }],
    });
  });

  it("the reproducer's signed re-run failed → reproduced true; then T15 and a developer run with the bugs (M5 AC 4)", async () => {
    const f = await failedQa();
    const tr = await reproduce(f, 1);
    expect(await q('SELECT reproduced, reproduction_test_run_id, reproduction_run_id FROM bug_reports WHERE id = $1', [f.bugId])).toEqual([
      { reproduced: true, reproduction_test_run_id: tr, reproduction_run_id: f.repro.id },
    ]);
    expect((await taskRow(f.task.id)).status).toBe('IN_PROGRESS');
    const dev = await devRuns(f.task.id);
    expect(dev).toHaveLength(2);
    expect(dev[1]!.agent_key).toBe(dev[0]!.agent_key);
    expect(dev[1]!.input).toMatchObject({ bugs: [{ title: 'no header row', severity: 'HIGH', stepsToReproduce: ['npm test'], expected: 'a header row', actual: 'none', reproduced: true }] });
  });

  it('a re-run that passed → reproduced false, still T15', async () => {
    const f = await failedQa();
    await reproduce(f, 0);
    expect(await q('SELECT reproduced FROM bug_reports WHERE id = $1', [f.bugId])).toEqual([{ reproduced: false }]);
    expect((await taskRow(f.task.id)).status).toBe('IN_PROGRESS');
  });

  it('the reproduction run fails → reproduced stays null and T15 still runs', async () => {
    const f = await failedQa();
    const token = await claim(h.t, f.repro.id);
    const res = await h.t.http.post(`/internal/v1/runs/${f.repro.id}/complete`).set(bearer(token)).send({
      schemaVersion: '1', status: 'failed', handoffs: [], escalations: [], usage: usage(1), error: { class: 'FATAL', code: 'EXECUTOR_DOWN', message: 'no executor' },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await h.relay();
    expect(await q('SELECT reproduced FROM bug_reports WHERE id = $1', [f.bugId])).toEqual([{ reproduced: null }]);
    expect((await taskRow(f.task.id)).status).toBe('IN_PROGRESS');
  });

  it('a developer cycle ending on the failed QA head → NO_CHANGES_SINCE_QA, task BLOCKED', async () => {
    const f = await failedQa();
    await reproduce(f, 1);
    const dev = await finishDev(f.task.id, f.workspace.id, H);
    const [row] = await q<{ status: string; error: { code?: string } }>('SELECT status, error FROM agent_runs WHERE id = $1', [dev.id]);
    expect(row).toMatchObject({ status: 'FAILED', error: { code: 'NO_CHANGES_SINCE_QA' } });
    expect((await taskRow(f.task.id)).status).toBe('BLOCKED');
  });

  it('the third QA failure escalates to BLOCKED ESCALATED and starts no developer run', async () => {
    const t = await approvedTask();
    await q('UPDATE tasks SET qa_cycles = 2 WHERE id = $1', [t.task.id]);
    const token = await claim(h.t, t.qaRun.id);
    const tr = await h.testRun(t.workspace.id, 'unit', H, 1, t.qaRun.id);
    await finishQa(t.qaRun.id, token, qaOutput(t.pr.id, { verdict: 'FAILED', bugReports: [bug(tr)] }));
    await h.relay();
    const [repro] = await runsOf(t.task.id, 'reproduction');
    const [b] = await q<{ id: string; qa_report_id: string }>('SELECT id, qa_report_id FROM bug_reports WHERE task_id = $1', [t.task.id]);
    await reproduce({ ...t, bugId: b!.id, qaReportId: b!.qa_report_id, repro: repro! }, 1);
    expect(await taskRow(t.task.id)).toMatchObject({ status: 'BLOCKED', blocked_reason: 'ESCALATED' });
    expect(await devRuns(t.task.id)).toHaveLength(1);
  });
});

describe('M5b final review fixes', () => {
  it('C1: a push during QA, then a re-approval → a QA run on the new head; the old run is claimed and finishes without moving the task', async () => {
    const { task, pr, qaRun, workspace, criterionId } = await approvedTask();
    // A push to H2 and a quick re-approval while the H run is still queued.
    await q('UPDATE pull_requests SET head_sha = $2 WHERE id = $1', [pr.id, H2]);
    const fresh = await h.t.app.get(QaPolicy).startQa(task.id);
    expect(fresh?.input).toMatchObject({ pullRequest: { headSha: H2 } });
    const token = await claim(h.t, qaRun.id); // the old run: no T12 for another head
    expect((await taskRow(task.id)).status).toBe('REVIEW_APPROVED');
    const tr = await h.testRun(workspace.id, 'unit', H, 0, qaRun.id);
    await finishQa(qaRun.id, token, qaOutput(pr.id, { scenarios: [scenario(criterionId, tr)] }));
    expect((await taskRow(task.id)).status).toBe('REVIEW_APPROVED');
  });

  it('C1: an old-head QA run that fails does not block the task re-approved on the new head', async () => {
    const { task, pr, qaRun } = await approvedTask();
    await q('UPDATE pull_requests SET head_sha = $2 WHERE id = $1', [pr.id, H2]);
    const token = await claim(h.t, qaRun.id);
    const res = await h.t.http.post(`/internal/v1/runs/${qaRun.id}/complete`).set(bearer(token)).send({
      schemaVersion: '1', status: 'failed', handoffs: [], escalations: [], usage: usage(1), error: { class: 'FATAL', code: 'LLM_DOWN', message: 'x' },
    });
    expect(res.status).toBe(200);
    expect((await taskRow(task.id)).status).toBe('REVIEW_APPROVED');
  });

  it('I1: a bug citing a failing run on a dirty worktree is not evidence (QA_EVIDENCE_INVALID)', async () => {
    const { task, pr, qaRun, workspace } = await approvedTask();
    const token = await claim(h.t, qaRun.id);
    const tr = await h.testRun(workspace.id, 'unit', H, 1, qaRun.id);
    await q('UPDATE test_runs SET dirty = true WHERE id = $1', [tr]);
    await finishQa(qaRun.id, token, qaOutput(pr.id, { verdict: 'FAILED', bugReports: [bug(tr)] }));
    expect((await runsOf(task.id, 'qa'))[0]).toMatchObject({ status: 'FAILED', error: { code: 'QA_EVIDENCE_INVALID' } });
  });

  it('I1: a re-run on a dirty worktree does not reproduce the bug', async () => {
    const f = await failedQa();
    const token = await claim(h.t, f.repro.id);
    const tr = await h.testRun(f.workspace.id, 'unit', H, 1, f.repro.id);
    await q('UPDATE test_runs SET dirty = true WHERE id = $1', [tr]);
    await complete(h.t, f.repro.id, token, { qaReportId: f.qaReportId, results: [{ bugId: f.bugId, testRunId: tr }] }, REPRO);
    expect(await q('SELECT reproduced FROM bug_reports WHERE id = $1', [f.bugId])).toEqual([{ reproduced: false }]);
  });

  it('I2: after a failed QA run blocks the task, the PO restoring it starts a new QA run', async () => {
    const { task, qaRun } = await approvedTask();
    const token = await claim(h.t, qaRun.id);
    await h.t.http.post(`/internal/v1/runs/${qaRun.id}/complete`).set(bearer(token)).send({
      schemaVersion: '1', status: 'failed', handoffs: [], escalations: [], usage: usage(1), error: { class: 'FATAL', code: 'LLM_DOWN', message: 'x' },
    });
    expect((await taskRow(task.id)).status).toBe('BLOCKED');
    await h.t.app.get(WorkflowService).transition({ taskId: task.id, to: 'QA_IN_PROGRESS', actor: h.po, expectedVersion: (await taskRow(task.id)).version });
    await h.relay();
    const runs = await runsOf(task.id, 'qa');
    expect(runs).toHaveLength(2);
    expect(runs[1]!.status).toBe('QUEUED');
  });

  it('I3: with the bug-reproducer disabled, a QA failure still goes back to the developer', async () => {
    await q("UPDATE agents SET enabled = false WHERE key = 'bug-reproducer'");
    try {
      const t = await approvedTask();
      const token = await claim(h.t, t.qaRun.id);
      const tr = await h.testRun(t.workspace.id, 'unit', H, 1, t.qaRun.id);
      await finishQa(t.qaRun.id, token, qaOutput(t.pr.id, { verdict: 'FAILED', bugReports: [bug(tr)] }));
      await h.relay(); // reproduce → no run
      await h.relay(); // qa_failed → T15
      expect((await taskRow(t.task.id)).status).toBe('IN_PROGRESS');
    } finally {
      await q("UPDATE agents SET enabled = true WHERE key = 'bug-reproducer'");
    }
  });

  it("I4: no usable workspace → the task is blocked 'QA_NO_WORKSPACE' instead of waiting forever", async () => {
    const { task } = await openTask();
    await setStatus(task.id, 'REVIEW_APPROVED');
    await q("UPDATE workspaces SET status = 'TEARING_DOWN' WHERE task_id = $1", [task.id]);
    await h.t.app.get(QaPolicy).startQa(task.id);
    expect(await taskRow(task.id)).toMatchObject({ status: 'BLOCKED', blocked_reason: expect.stringContaining('QA_NO_WORKSPACE') });
  });
});
