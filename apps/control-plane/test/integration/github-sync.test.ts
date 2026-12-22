import { createHmac, randomUUID } from 'node:crypto';
import { type Queue, UnrecoverableError, Worker } from 'bullmq';
import { APP_CONFIG, type AppConfig } from '../../src/config/config.js';
import { GithubSyncQueue } from '../../src/github/github-sync.queue.js';
import { GithubSyncWorker } from '../../src/github/github-sync.worker.js';
import { PullRequestsService } from '../../src/github/pull-requests.service.js';
import { createRedis, QUEUES } from '../../src/queue/queue.module.js';
import { DB, type Db } from '../../src/database/database.module.js';
import { loadFacts } from '../../src/workflow/facts-loader.js';
import { GithubApp } from '../../src/github/github-app.js';
import { GithubEventsWorker } from '../../src/github/github-events.worker.js';
import { PullRequestReviewsService } from '../../src/github/pull-request-reviews.service.js';
import { GITHUB_EVENTS_QUEUE, GITHUB_SYNC_QUEUE } from '../../src/queue/queue.module.js';
import { eq } from 'drizzle-orm';
import { tasks } from '../../src/database/schema.js';
import { scanForTokens } from '../support/token-scan.js';
import { PrPoller } from '../../src/github/pr-poller.js';
import { type PrSnapshot, PullRequestSyncService } from '../../src/github/pull-request-sync.service.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { drainGithubSync, waitingGithubSyncJobIds } from '../support/drain-queue.js';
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
    // A PO decision, so with the TOTP step-up (M5d: the human gate needs mfa_verified).
    `INSERT INTO approvals (id, project_id, kind, subject_type, subject_id, bound_sha, summary, details, requested_by, status, decided_by, decided_at, mfa_verified)
     SELECT gen_random_uuid(), project_id, 'merge', 'task', id, $2, 'merge', '{}', '{"type":"system"}', $3, $4, now(), $4::uuid IS NOT NULL FROM tasks WHERE id = $1 RETURNING id`,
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

describe('the poller (IN-84)', () => {
  const poll = async () => {
    const n = await h.t.app.get(PrPoller).tick();
    await drainGithubSync(h.t);
    return n;
  };
  const fakePull = (full: string, number: number) => h.fake.pulls.find((p) => p.repo === full && p.number === number)!;
  const numberOf = async (prId: string) => (await q<{ number: number }>('SELECT number FROM pull_requests WHERE id = $1', [prId]))[0]!.number;

  it('a PR merged on GitHub with webhooks off is reflected after one poll tick (M4 AC 5)', async () => {
    const { task, pr, repo } = await openTask();
    const gh = fakePull(repo.full, await numberOf(pr.id));
    Object.assign(gh, { state: 'closed', merged: true, merge_commit_sha: 'f'.repeat(40), merged_by: { login: 'octo' }, updated_at: '2026-12-22T11:00:00Z' });
    expect(await poll()).toBeGreaterThanOrEqual(1);
    expect((await q('SELECT state, merged_sha, merged_by_login FROM pull_requests WHERE id = $1', [pr.id]))[0]).toEqual({
      state: 'merged', merged_sha: 'f'.repeat(40), merged_by_login: 'octo',
    });
    expect((await taskRow(task.id)).blocked_reason).toBe('MERGED_WITHOUT_AETHER_APPROVAL: merged on GitHub by octo at ccccccc');
  });

  it('an unchanged PR answers 304: the second poll sends If-None-Match and changes only last_synced_at', async () => {
    const { pr, repo } = await openTask();
    const n = await numberOf(pr.id);
    await poll();
    const [before] = await q<{ updated_at: Date; last_synced_at: Date; etag: string }>('SELECT updated_at, last_synced_at, etag FROM pull_requests WHERE id = $1', [pr.id]);
    expect(before!.etag).toMatch(/^W\/"/);
    h.fake.reset();
    await poll();
    const get = h.fake.requests.find((r) => r.method === 'GET' && r.path === `/repos/${repo.full}/pulls/${n}`);
    expect(get?.ifNoneMatch).toBe(before!.etag);
    const [after] = await q<{ updated_at: Date; last_synced_at: Date; etag: string }>('SELECT updated_at, last_synced_at, etag FROM pull_requests WHERE id = $1', [pr.id]);
    expect(after!.updated_at).toEqual(before!.updated_at);
    expect(after!.etag).toBe(before!.etag);
    expect(after!.last_synced_at.getTime()).toBeGreaterThan(before!.last_synced_at.getTime());
  });

  it('check suites on the head are stored; a failing suite refuses T12 (REVIEW_APPROVED → QA_IN_PROGRESS)', async () => {
    const { task, pr, repo } = await openTask();
    h.fake.checkSuites[`${repo.full}:${H}`] = [
      { id: 51, head_sha: H, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } },
      { id: 52, head_sha: H, status: 'completed', conclusion: 'failure', app: { slug: 'circleci' } },
    ];
    await poll();
    expect(await q('SELECT github_suite_id::int AS id, app_slug, conclusion FROM pr_check_suites WHERE pull_request_id = $1 ORDER BY github_suite_id', [pr.id])).toEqual([
      { id: 51, app_slug: 'github-actions', conclusion: 'success' },
      { id: 52, app_slug: 'circleci', conclusion: 'failure' },
    ]);
    await setStatus(task.id, 'REVIEW_APPROVED');
    const { version } = await taskRow(task.id);
    await expect(h.t.app.get(WorkflowService).transition({ taskId: task.id, to: 'QA_IN_PROGRESS', actor: { type: 'system', component: 'test' }, expectedVersion: version }))
      .rejects.toMatchObject({ detail: expect.stringContaining('CI checks are failing on the head SHA') });
    h.fake.checkSuites[`${repo.full}:${H}`]![1]!.conclusion = 'success';
    await poll();
    await h.t.app.get(WorkflowService).transition({ taskId: task.id, to: 'QA_IN_PROGRESS', actor: { type: 'system', component: 'test' }, expectedVersion: version });
  });

  it('the poller skips closed PRs and disabled repositories', async () => {
    const closed = await openTask();
    const disabled = await openTask();
    await q("UPDATE pull_requests SET state = 'closed' WHERE id = $1", [closed.pr.id]);
    await q('UPDATE repositories SET enabled = false WHERE id = $1', [disabled.repo.id]);
    await drainGithubSync(h.t);
    await h.t.app.get(PrPoller).tick();
    const ids = await waitingGithubSyncJobIds(h.t);
    expect(ids).not.toContain(`sync-${closed.pr.id}`);
    expect(ids).not.toContain(`sync-${disabled.pr.id}`);
    await drainGithubSync(h.t);
  });

  it('a 404 for the PR blocks the task once and stops polling it', async () => {
    const { task, pr, repo } = await openTask();
    const n = await numberOf(pr.id);
    h.fake.pulls.splice(h.fake.pulls.indexOf(fakePull(repo.full, n)), 1);
    await poll();
    await poll();
    const row = await taskRow(task.id);
    expect(row.status).toBe('BLOCKED');
    expect(row.blocked_reason).toBe(`PR_GONE: ${repo.full}#${n} is no longer visible to the App`);
    expect(await q("SELECT 1 FROM audit.events WHERE action = 'task.transitioned' AND subject_id = $1 AND data->>'transition' = 'T21'", [task.id])).toHaveLength(1);
    expect((await q('SELECT state FROM pull_requests WHERE id = $1', [pr.id]))[0]).toEqual({ state: 'closed' });
  });

  it('sync tokens are pull_requests:read + checks:read, limited to the repository', async () => {
    const { pr, repo } = await openTask();
    await drainGithubSync(h.t);
    h.fake.reset();
    await h.t.app.get(PullRequestSyncService).poll(pr.id);
    expect(h.fake.minted.map((m) => m.body)).toEqual([{ repository_ids: [h.repoIdOf(repo.full)], permissions: { pull_requests: 'read', checks: 'read' } }]);
  });
});

describe('webhook events (IN-84)', () => {
  const SECRET = 'whsec-'.padEnd(40, 'x');
  /** A signed delivery, processed as the github-events worker would; returns the delivery's status. */
  async function webhook(event: string, payload: Record<string, unknown>): Promise<string> {
    const id = randomUUID();
    const body = JSON.stringify({ installation: h.fake.installations[0], ...payload });
    const res = await h.t.http.post('/webhooks/github').set('content-type', 'application/json').set('x-github-event', event).set('x-github-delivery', id)
      .set('x-hub-signature-256', `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`).send(body);
    expect(res.status).toBe(202);
    await h.t.app.get(GithubEventsWorker).process(id);
    return (await q<{ status: string }>('SELECT status FROM webhook_deliveries WHERE delivery_id = $1', [id]))[0]!.status;
  }
  async function pullPayload(prId: string, over: Record<string, unknown>) {
    const [row] = await q<{ number: number; full_name: string; github_repo_id: string; head_branch: string }>(
      'SELECT p.number, r.full_name, r.github_repo_id, p.head_branch FROM pull_requests p JOIN repositories r ON r.id = p.repository_id WHERE p.id = $1', [prId],
    );
    const pull = { state: 'open', merged: false, merge_commit_sha: null, merged_by: null, draft: false, head: { sha: H, ref: row!.head_branch }, updated_at: '2026-12-22T10:00:00Z', ...over };
    return { number: row!.number, pull_request: { number: row!.number, ...pull }, repository: { id: Number(row!.github_repo_id), full_name: row!.full_name }, sender: { login: 'octo' } };
  }

  it('pull_request.synchronize for a known PR applies the new head (T20 on a reviewed task)', async () => {
    const { task, pr } = await openTask();
    await mergeApproval(task.id, H);
    await setStatus(task.id, 'QA_PASSED');
    expect(await webhook('pull_request', { action: 'synchronize', ...(await pullPayload(pr.id, { head: { sha: H2 } })) })).toBe('processed');
    expect((await taskRow(task.id)).status).toBe('IN_REVIEW');
  });

  it('pull_request.closed merged=true is applied like a poll', async () => {
    const { task, pr } = await openTask();
    const payload = await pullPayload(pr.id, { state: 'closed', merged: true, merge_commit_sha: 'f'.repeat(40), merged_by: { login: 'octo' } });
    expect(await webhook('pull_request', { action: 'closed', ...payload })).toBe('processed');
    expect((await q('SELECT state FROM pull_requests WHERE id = $1', [pr.id]))[0]).toEqual({ state: 'merged' });
    expect((await taskRow(task.id)).blocked_reason).toBe('MERGED_WITHOUT_AETHER_APPROVAL: merged on GitHub by octo at ccccccc');
  });

  it('a synchronize delivered after closed does not reopen the row', async () => {
    const { task, pr } = await openTask();
    await webhook('pull_request', { action: 'closed', ...(await pullPayload(pr.id, { state: 'closed', updated_at: '2026-12-22T11:00:00Z' })) });
    await webhook('pull_request', { action: 'synchronize', ...(await pullPayload(pr.id, { head: { sha: H2 }, updated_at: '2026-12-22T10:30:00Z' })) });
    expect((await q('SELECT state, head_sha FROM pull_requests WHERE id = $1', [pr.id]))[0]).toEqual({ state: 'closed', head_sha: H });
    expect((await taskRow(task.id)).blocked_reason).toBe('PR_CLOSED: closed on GitHub by octo');
  });

  it("push to a known PR's head branch adds one sync job; a push of a SHA the platform pushed records no external push", async () => {
    const { pr, workspace, repo } = await openTask();
    await drainGithubSync(h.t);
    const push = { ref: `refs/heads/${workspace.branch}`, after: H, repository: { id: h.repoIdOf(repo.full), full_name: repo.full } };
    expect(await webhook('push', push)).toBe('processed');
    expect(await webhook('push', push)).toBe('processed');
    expect((await waitingGithubSyncJobIds(h.t)).filter((id) => id === `sync-${pr.id}`)).toHaveLength(1);
    await drainGithubSync(h.t);
    expect(await prAudits(pr.id, 'github.external_push')).toHaveLength(0);
  });

  it('check_suite.completed is stored for the PR whose head it names', async () => {
    const { pr, repo } = await openTask();
    const suite = { id: 77, head_sha: H, status: 'completed', conclusion: 'failure', app: { slug: 'github-actions' } };
    expect(await webhook('check_suite', { action: 'completed', check_suite: suite, repository: { id: h.repoIdOf(repo.full), full_name: repo.full } })).toBe('processed');
    expect(await q('SELECT head_sha, conclusion FROM pr_check_suites WHERE pull_request_id = $1', [pr.id])).toEqual([{ head_sha: H, conclusion: 'failure' }]);
  });

  it('events for unknown PRs, branches and heads are ignored', async () => {
    const { pr, repo } = await openTask();
    const repository = { id: h.repoIdOf(repo.full), full_name: repo.full };
    const unknown = await pullPayload(pr.id, {});
    expect(await webhook('pull_request', { action: 'synchronize', ...unknown, number: 99999, pull_request: { ...unknown.pull_request, number: 99999 } })).toBe('ignored');
    expect(await webhook('push', { ref: 'refs/heads/someone-else', after: H2, repository })).toBe('ignored');
    expect(await webhook('check_suite', { action: 'completed', check_suite: { id: 78, head_sha: H3, status: 'completed', conclusion: 'success' }, repository })).toBe('ignored');
    expect(await webhook('pull_request', { action: 'labeled', ...(await pullPayload(pr.id, {})) })).toBe('ignored');
  });

  it("installation_repositories.removed blocks the repository's active tasks", async () => {
    const { task, repo } = await openTask();
    const removed = { action: 'removed', repositories_removed: [{ id: h.repoIdOf(repo.full), full_name: repo.full }], repositories_added: [] };
    expect(await webhook('installation_repositories', removed)).toBe('processed');
    expect(await taskRow(task.id)).toMatchObject({ status: 'BLOCKED', blocked_reason: 'REPO_ACCESS_REMOVED: the GitHub App no longer has access to the repository' });
  });
});

describe('review posting (IN-86)', () => {
  const reviews = () => h.t.app.get(PullRequestReviewsService);
  const numberOf = async (prId: string) => (await q<{ number: number }>('SELECT number FROM pull_requests WHERE id = $1', [prId]))[0]!.number;

  it('a blocking review is REQUEST_CHANGES with inline comments on the head commit; a non-blocking one is COMMENT', async () => {
    const { pr, repo } = await openTask();
    const n = await numberOf(pr.id);
    h.fake.reset();
    const id = await reviews().post(pr.id, { headSha: H, blocking: true, body: 'Two <b>problems</b>', comments: [{ path: 'src/export.ts', line: 3, body: 'off <i>by</i> one' }] });
    expect(id).toBeGreaterThan(5000);
    await reviews().post(pr.id, { headSha: H, blocking: false, body: 'Looks fine', comments: [] });
    expect(h.fake.reviews.filter((r) => r.repo === repo.full && r.number === n)).toEqual([
      { repo: repo.full, number: n, commit_id: H, event: 'REQUEST_CHANGES', body: 'Two &lt;b&gt;problems&lt;/b&gt;', comments: [{ path: 'src/export.ts', line: 3, side: 'RIGHT', body: 'off &lt;i&gt;by&lt;/i&gt; one' }] },
      { repo: repo.full, number: n, commit_id: H, event: 'COMMENT', body: 'Looks fine', comments: [] },
    ]);
    const posts = h.fake.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/reviews'));
    expect(posts.map((r) => h.fake.scopeOf(r.authorization))).toEqual([
      { repositoryIds: [h.repoIdOf(repo.full)], permissions: { pull_requests: 'write' } },
      { repositoryIds: [h.repoIdOf(repo.full)], permissions: { pull_requests: 'write' } },
    ]);
  });

  it('posting on a stale head → 409 STALE_HEAD, nothing sent', async () => {
    const { pr } = await openTask();
    h.fake.reset();
    await expect(reviews().post(pr.id, { headSha: H2, blocking: false, body: 'x', comments: [] })).rejects.toMatchObject({ code: 'STALE_HEAD' });
    expect(h.fake.requests).toHaveLength(0);
  });

  it('the GitHub client refuses to send an APPROVE review, whichever route it takes', async () => {
    const { client } = h.t.app.get(GithubApp).require();
    const opts = { auth: { token: 'ghs_notarealtoken' }, installationId: 301, body: { event: 'APPROVE' } };
    await expect(client.request('POST', '/repos/acme/pr1/pulls/1/reviews', opts)).rejects.toThrow(/never submits APPROVE/);
    await expect(client.request('POST', '/repos/acme/pr1/pulls/1/reviews/9/events', opts)).rejects.toThrow(/never submits APPROVE/);
    expect(h.fake.requests.filter((r) => r.path.includes('/reviews'))).toHaveLength(0);
  });
});

describe('final review fixes', () => {
  const syncQueue = () => h.t.app.get<Queue>(GITHUB_SYNC_QUEUE);

  it('C1: a job that failed for good does not swallow later adds of its id', async () => {
    const { pr } = await openTask();
    await drainGithubSync(h.t);
    const failing = new Worker(QUEUES.githubSync, () => { throw new UnrecoverableError('GitHub unreachable'); }, { connection: createRedis(h.t.app.get<AppConfig>(APP_CONFIG)) });
    try {
      await h.t.app.get(GithubSyncQueue).add({ kind: 'sync', pullRequestId: pr.id });
      for (let i = 0; i < 100 && (await (await syncQueue().getJob(`sync-${pr.id}`))?.getState()) !== 'failed'; i++) await new Promise((r) => setTimeout(r, 50));
      expect(await (await syncQueue().getJob(`sync-${pr.id}`))?.getState()).toBe('failed');
    } finally {
      await failing.close();
    }
    await h.t.app.get(GithubSyncQueue).add({ kind: 'sync', pullRequestId: pr.id });
    expect(await waitingGithubSyncJobIds(h.t)).toContain(`sync-${pr.id}`);
    await drainGithubSync(h.t);
  });

  it('C1: an ensure job that ran out of attempts blocks its task', async () => {
    const { task } = await completedTask();
    await h.relay();
    await h.t.app.get(GithubSyncWorker).exhausted({ kind: 'ensure', taskId: task.id }, 'GitHub 502 after 10 attempts');
    expect(await taskRow(task.id)).toMatchObject({ status: 'BLOCKED', blocked_reason: 'PR_POLICY: SYNC_EXHAUSTED GitHub 502 after 10 attempts' });
    await drainGithubSync(h.t);
  });

  it('I1: the commit the platform pushes is recorded before the push, so a sync during the push is no external push', async () => {
    const { task, pr, workspace, runId } = await openTask();
    await setStatus(task.id, 'IMPLEMENTATION_COMPLETE');
    await q('UPDATE workspaces SET head_sha = $2 WHERE id = $1', [workspace.id, H3]);
    h.heads[workspace.id] = H3;
    h.onNextPush(() => sync().apply(pr.id, snap({ headSha: H3 })));
    await h.t.app.get(PullRequestsService).ensure(task.id);
    expect(await prAudits(pr.id, 'github.external_push')).toHaveLength(0);
    expect(await q('SELECT run_id FROM pr_commits WHERE pull_request_id = $1 AND sha = $2', [pr.id, H3])).toEqual([{ run_id: runId }]);
    expect((await taskRow(task.id)).status).toBe('PR_OPEN');
  });

  it('I1: a head someone else pushed during the push is not overwritten; the task is blocked', async () => {
    const { task, pr } = await openTask();
    await setStatus(task.id, 'IMPLEMENTATION_COMPLETE');
    h.onNextPush(() => sync().apply(pr.id, snap({ headSha: H2 })));
    await h.t.app.get(PullRequestsService).ensure(task.id);
    expect((await q('SELECT head_sha FROM pull_requests WHERE id = $1', [pr.id]))[0]).toEqual({ head_sha: H2 });
    const row = await taskRow(task.id);
    expect(row.status).toBe('BLOCKED');
    expect(row.blocked_reason).toContain('HEAD_MOVED_ON_GITHUB');
  });

  it('I2: a BLOCKED task is judged on the PR head, and unblocking a reviewed task after a push runs T20', async () => {
    const { task, pr } = await openTask();
    await mergeApproval(task.id, H);
    await q("UPDATE tasks SET status = 'BLOCKED', status_before_block = 'AWAITING_HUMAN_APPROVAL', blocked_reason = 'paused' WHERE id = $1", [task.id]);
    await sync().apply(pr.id, snap({ headSha: H2 }));
    const facts = await h.t.app.get<Db>(DB).transaction(async (tx) => loadFacts(tx, (await tx.select().from(tasks).where(eq(tasks.id, task.id)))[0]!));
    expect(facts.evidence?.headSha).toBe(H2);
    const { version } = await taskRow(task.id);
    // Restored into AWAITING_HUMAN_APPROVAL (QA_PASSED's own entry guard needs M5's QA record), then T20.
    await h.t.app.get(WorkflowService).transition({ taskId: task.id, to: 'AWAITING_HUMAN_APPROVAL', actor: h.po, expectedVersion: version });
    expect((await taskRow(task.id)).status).toBe('IN_REVIEW');
  });

  it('I3: a merge of a BLOCKED task is audited, and unblocking it into AWAITING_HUMAN_APPROVAL reacts to the merge', async () => {
    const { task, pr } = await openTask();
    await q("UPDATE tasks SET status = 'BLOCKED', status_before_block = 'AWAITING_HUMAN_APPROVAL', blocked_reason = 'paused' WHERE id = $1", [task.id]);
    await sync().apply(pr.id, snap({ state: 'closed', merged: true, mergedSha: 'f'.repeat(40), mergedBy: 'octo', closedBy: 'octo' }));
    expect(await audits(task.id, 'merge.unapproved_by_platform')).toHaveLength(1);
    const { version } = await taskRow(task.id);
    await h.t.app.get(WorkflowService).transition({ taskId: task.id, to: 'AWAITING_HUMAN_APPROVAL', actor: h.po, expectedVersion: version });
    const row = await taskRow(task.id);
    expect(row.status).toBe('BLOCKED');
    expect(row.blocked_reason).toMatch(/^MERGED_WITHOUT_AETHER_APPROVAL: merged on GitHub by octo/);
    expect(await audits(task.id, 'merge.unapproved_by_platform')).toHaveLength(1);
  });

  it('I4: a repository the App can no longer reach blocks the task as PR_GONE', async () => {
    const { task, pr, repo } = await openTask();
    await drainGithubSync(h.t);
    const [n] = await q<{ number: number }>('SELECT number FROM pull_requests WHERE id = $1', [pr.id]);
    h.fake.repos.splice(h.fake.repos.findIndex((r) => r.full_name === repo.full), 1);
    await sync().poll(pr.id);
    expect(await taskRow(task.id)).toMatchObject({ status: 'BLOCKED', blocked_reason: `PR_GONE: ${repo.full}#${n!.number} is no longer visible to the App` });
  });
});

describe('after the whole file', () => {
  it('no request to GitHub carried an APPROVE review', () => {
    expect(h.fake.approveAttempts).toBe(0);
    expect(h.fake.reviews.every((r) => r.event !== 'APPROVE')).toBe(true);
  });

  it('the token scan finds a planted token in a table and in extra text', async () => {
    const planted = h.fake.everMinted[0]!;
    await q('CREATE TABLE scan_probe (v text)');
    try {
      await q('INSERT INTO scan_probe VALUES ($1)', [`leaked ${planted} here`]);
      expect(await scanForTokens(h.infra.ownerPool, [planted], { probe: 'x ghs_abcdefghijkl y', clean: 'nothing' })).toEqual(['public.scan_probe', 'probe']);
    } finally {
      await q('DROP TABLE scan_probe');
    }
  });

  it('no installation token in any table, the github-sync or github-events job data, or the logs (M4 AC 4)', async () => {
    expect(h.fake.everMinted.length).toBeGreaterThan(5);
    const jobs = async (token: symbol) => JSON.stringify((await h.t.app.get<Queue>(token).getJobs()).map((j) => j.data));
    const hits = await scanForTokens(h.infra.ownerPool, h.fake.everMinted, {
      logs: h.t.logs.lines.join('\n'), 'redis:github-sync': await jobs(GITHUB_SYNC_QUEUE), 'redis:github-events': await jobs(GITHUB_EVENTS_QUEUE),
    });
    expect(hits).toEqual([]);
  });
});
