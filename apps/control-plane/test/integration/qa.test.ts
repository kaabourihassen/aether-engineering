import { DB, type Db } from '../../src/database/database.module.js';
import { type PrSnapshot, PullRequestSyncService } from '../../src/github/pull-request-sync.service.js';
import { insertQaReport } from '../../src/quality/qa.repo.js';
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
