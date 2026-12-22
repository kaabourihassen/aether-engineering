import type { Finding } from '@aether/contracts';
import { DB, type Db } from '../../src/database/database.module.js';
import { type PrSnapshot, PullRequestSyncService } from '../../src/github/pull-request-sync.service.js';
import { insertReview } from '../../src/quality/reviews.repo.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { H, usePrHarness } from './pr-harness.js';

/** M5a (IN-87..IN-91): Code Reviewer runs, their records and what they do to the task. */
const h = usePrHarness();
const { q, deliver, taskRow, completedTask } = h;
const H2 = 'd'.repeat(40);
const SYS = { type: 'system' as const, component: 'test' };

async function openTask() {
  const done = await completedTask();
  await deliver();
  const [pr] = await q<{ id: string }>('SELECT id FROM pull_requests WHERE task_id = $1', [done.task.id]);
  return { ...done, pr: pr! };
}
const setStatus = (taskId: string, status: string) => q('UPDATE tasks SET status = $2 WHERE id = $1', [taskId, status]);
const agentId = async (key: string) => (await q<{ id: string }>('SELECT id FROM agents WHERE key = $1', [key]))[0]!.id;
const finding = (over: Partial<Finding> = {}): Finding => ({
  severity: 'LOW', category: 'maintainability', title: 'naming', rationale: 'unclear', suggestion: 'rename', blocking: false, ...over,
});
async function review(prId: string, runId: string, over: { outcome?: string; headSha?: string; findings?: Finding[]; reviewer?: string } = {}) {
  return h.t.app.get<Db>(DB).transaction(async (tx) =>
    insertReview(tx, {
      pullRequestId: prId, runId, reviewerAgentId: await agentId(over.reviewer ?? 'code-reviewer'), kind: 'code', headSha: over.headSha ?? H,
      outcome: (over.outcome ?? 'APPROVED') as never, summary: 'looks right', report: {}, stale: false, findings: over.findings ?? [],
    }),
  );
}
const approve = async (taskId: string) =>
  h.t.app.get(WorkflowService).transition({ taskId, to: 'REVIEW_APPROVED', actor: SYS, expectedVersion: (await taskRow(taskId)).version });

describe('review records and the review fact (IN-87)', () => {
  it('a non-stale code review on the head is the review fact: T8 passes for APPROVED with no blocking findings', async () => {
    const { task, pr, runId } = await openTask();
    await setStatus(task.id, 'IN_REVIEW');
    await review(pr.id, runId, { findings: [finding()] });
    await approve(task.id);
    expect((await taskRow(task.id)).status).toBe('REVIEW_APPROVED');
  });

  it('a CRITICAL finding is stored blocking even when the reviewer says it is not, and refuses T8', async () => {
    const { task, pr, runId } = await openTask();
    await setStatus(task.id, 'IN_REVIEW');
    const id = await review(pr.id, runId, { findings: [finding({ severity: 'CRITICAL', category: 'security', blocking: false })] });
    expect(await q('SELECT blocking, status FROM review_findings WHERE review_id = $1', [id])).toEqual([{ blocking: true, status: 'open' }]);
    await expect(approve(task.id)).rejects.toMatchObject({ detail: expect.stringContaining('blocking review findings are open') });
  });

  it('the reviewer must not be the PR author', async () => {
    const { task, pr, runId } = await openTask();
    await setStatus(task.id, 'IN_REVIEW');
    await review(pr.id, runId, { reviewer: 'backend-developer' });
    await expect(approve(task.id)).rejects.toMatchObject({ detail: expect.stringContaining('reviewer is the author (no self-approval)') });
  });

  it("T20 marks the old head's reviews stale; the review fact is then gone", async () => {
    const { task, pr, runId } = await openTask();
    const id = await review(pr.id, runId);
    await setStatus(task.id, 'REVIEW_APPROVED');
    const snap: PrSnapshot = { state: 'open', merged: false, mergedSha: null, mergedBy: null, headSha: H2, draft: false, closedBy: null, githubUpdatedAt: null };
    await h.t.app.get(PullRequestSyncService).apply(pr.id, snap);
    expect((await taskRow(task.id)).status).toBe('IN_REVIEW');
    await h.relay();
    expect((await q('SELECT stale FROM reviews WHERE id = $1', [id]))[0]).toEqual({ stale: true });
    await expect(approve(task.id)).rejects.toMatchObject({ detail: expect.stringContaining('evidence source unavailable') });
  });
});
