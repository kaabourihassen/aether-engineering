import { type PrSnapshot, PullRequestSyncService } from '../../src/github/pull-request-sync.service.js';
import { OWNER } from './harness.js';
import { H, usePrHarness } from './pr-harness.js';

/**
 * M4c (IN-83): a GitHub view of a pull request lands through `PullRequestSyncService.apply`, and the task reacts:
 * a new head makes reviewed work stale (T20), a merge or a close is reflected, external commits are recorded.
 * States after PR_OPEN are set directly: their review and QA runs arrive in M5.
 */
const h = usePrHarness();
const { q, deliver, taskRow, completedTask } = h;
const sync = () => h.t.app.get(PullRequestSyncService);
const H2 = 'd'.repeat(40);
const H3 = 'e'.repeat(40);

async function openTask() {
  const done = await completedTask();
  await deliver();
  expect((await taskRow(done.task.id)).status).toBe('PR_OPEN');
  const [pr] = await q<{ id: string; head_sha: string }>('SELECT id, head_sha FROM pull_requests WHERE task_id = $1', [done.task.id]);
  return { ...done, pr: pr! };
}
const setStatus = (taskId: string, status: string) => q('UPDATE tasks SET status = $2 WHERE id = $1', [taskId, status]);
async function mergeApproval(taskId: string, boundSha: string, status = 'approved') {
  const [owner] = await q<{ id: string }>('SELECT id FROM users WHERE email = $1', [OWNER.email]);
  const [row] = await q<{ id: string }>(
    `INSERT INTO approvals (id, project_id, kind, subject_type, subject_id, bound_sha, summary, details, requested_by, status, decided_by, decided_at)
     SELECT gen_random_uuid(), project_id, 'merge', 'task', id, $2, 'merge', '{}', '{"type":"system"}', $3, $4, now() FROM tasks WHERE id = $1 RETURNING id`,
    [taskId, boundSha, status, status === 'pending' ? null : owner!.id],
  );
  return row!.id;
}
const snap = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  state: 'open', merged: false, mergedSha: null, mergedBy: null, headSha: H, draft: false, closedBy: null, githubUpdatedAt: null, ...over,
});
const audits = (taskId: string, action: string) =>
  q<{ data: Record<string, unknown> }>("SELECT data FROM audit.events WHERE action = $2 AND subject_id = $1", [taskId, action]);
const prAudits = (prId: string, action: string) =>
  q<{ data: Record<string, unknown> }>("SELECT data FROM audit.events WHERE action = $2 AND data->>'pullRequestId' = $1", [prId, action]);

describe('pull request sync (IN-83)', () => {
  it('a new head on a REVIEW_APPROVED task → T20 to IN_REVIEW and the merge approval bound to the old SHA is superseded (M4 AC 7)', async () => {
    const { task, pr } = await openTask();
    const approval = await mergeApproval(task.id, H);
    await setStatus(task.id, 'REVIEW_APPROVED');
    expect(await sync().apply(pr.id, snap({ headSha: H2 }))).toBe('updated');
    expect((await taskRow(task.id)).status).toBe('IN_REVIEW');
    const [t20] = await q<{ actor: Record<string, unknown> }>(
      "SELECT actor FROM audit.events WHERE action = 'task.transitioned' AND subject_id = $1 AND data->>'transition' = 'T20'", [task.id],
    );
    expect(t20).toMatchObject({ actor: { type: 'system', component: 'github-sync' } });
    await deliver();
    expect((await q('SELECT status FROM approvals WHERE id = $1', [approval]))[0]).toEqual({ status: 'superseded' });
    expect((await q('SELECT head_sha FROM pull_requests WHERE id = $1', [pr.id]))[0]).toEqual({ head_sha: H2 });
  });

  it('a head the platform did not push is an external commit; a head the platform pushed is not', async () => {
    const { pr, runId } = await openTask();
    await sync().apply(pr.id, snap({ headSha: H2 }));
    expect(await q('SELECT run_id FROM pr_commits WHERE pull_request_id = $1 AND sha = $2', [pr.id, H2])).toEqual([{ run_id: null }]);
    expect(await prAudits(pr.id, 'github.external_push')).toEqual([{ data: { pullRequestId: pr.id, sha: H2 } }]);
    await q('INSERT INTO pr_commits (pull_request_id, sha, run_id, pushed_at) VALUES ($1, $2, $3, now())', [pr.id, H3, runId]);
    await sync().apply(pr.id, snap({ headSha: H3 }));
    expect(await prAudits(pr.id, 'github.external_push')).toHaveLength(1);
  });

  it('merged while AWAITING_HUMAN_APPROVAL with no review record → T17 refused, never MERGED, blocked with the guard reason', async () => {
    const { task, pr } = await openTask();
    await mergeApproval(task.id, H);
    await setStatus(task.id, 'AWAITING_HUMAN_APPROVAL');
    await sync().apply(pr.id, snap({ state: 'closed', merged: true, mergedSha: 'f'.repeat(40), mergedBy: 'octo', closedBy: 'octo' }));
    const row = await taskRow(task.id);
    expect(row.status).toBe('BLOCKED');
    expect(row.blocked_reason).toBe('MERGED_WITHOUT_AETHER_APPROVAL: merged on GitHub by octo at ccccccc (merged SHA differs from the reviewed SHA)');
    expect((await q('SELECT state, merged_sha, merged_by_login FROM pull_requests WHERE id = $1', [pr.id]))[0]).toEqual({
      state: 'merged', merged_sha: 'f'.repeat(40), merged_by_login: 'octo',
    });
  });

  it('merged while IN_REVIEW → never MERGED; blocked once and one merge.unapproved_by_platform audit row, also after a second apply', async () => {
    const { task, pr } = await openTask();
    await setStatus(task.id, 'IN_REVIEW');
    const merged = snap({ state: 'closed', merged: true, mergedSha: 'f'.repeat(40), mergedBy: 'octo', closedBy: 'octo' });
    await sync().apply(pr.id, merged);
    expect(await sync().apply(pr.id, merged)).toBe('unchanged');
    const row = await taskRow(task.id);
    expect(row.status).toBe('BLOCKED');
    expect(row.blocked_reason).toBe('MERGED_WITHOUT_AETHER_APPROVAL: merged on GitHub by octo at ccccccc');
    expect(await audits(task.id, 'merge.unapproved_by_platform')).toEqual([{ data: { pullRequestId: pr.id, mergedSha: 'f'.repeat(40), headSha: H, mergedBy: 'octo' } }]);
  });

  it('closed unmerged → BLOCKED with who closed it', async () => {
    const { task, pr } = await openTask();
    await sync().apply(pr.id, snap({ state: 'closed', closedBy: 'octo' }));
    const row = await taskRow(task.id);
    expect(row.status).toBe('BLOCKED');
    expect(row.blocked_reason).toBe('PR_CLOSED: closed on GitHub by octo');
  });

  it('apply of the same snapshot twice → unchanged, no second transition; an older snapshot is ignored', async () => {
    const { task, pr } = await openTask();
    await mergeApproval(task.id, H);
    await setStatus(task.id, 'QA_PASSED');
    const newer = snap({ headSha: H2, githubUpdatedAt: '2026-12-22T10:00:00Z' });
    expect(await sync().apply(pr.id, newer)).toBe('updated');
    expect(await sync().apply(pr.id, newer)).toBe('unchanged');
    expect(await sync().apply(pr.id, snap({ headSha: H3, githubUpdatedAt: '2026-12-22T09:00:00Z' }))).toBe('unchanged');
    expect(await q("SELECT 1 FROM audit.events WHERE action = 'task.transitioned' AND subject_id = $1 AND data->>'transition' = 'T20'", [task.id])).toHaveLength(1);
    expect((await q('SELECT head_sha FROM pull_requests WHERE id = $1', [pr.id]))[0]).toEqual({ head_sha: H2 });
  });

  it('blockTasksOfRepositories blocks non-terminal tasks only', async () => {
    const a = await openTask();
    const b = await completedTask();
    await setStatus(b.task.id, 'DONE');
    const n = await sync().blockTasksOfRepositories([a.repo.id, b.repo.id], 'REPO_ACCESS_REMOVED: the installation lost access');
    expect(n).toBe(1);
    expect(await taskRow(a.task.id)).toMatchObject({ status: 'BLOCKED', blocked_reason: 'REPO_ACCESS_REMOVED: the installation lost access' });
    expect((await taskRow(b.task.id)).status).toBe('DONE');
  });
});
