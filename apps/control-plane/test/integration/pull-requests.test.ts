import type { Actor } from '../../src/audit/audit-hash.js';
import type { Queue } from 'bullmq';
import { GithubSyncQueue } from '../../src/github/github-sync.queue.js';
import { GITHUB_SYNC_QUEUE } from '../../src/queue/queue.module.js';
import { scanForTokens } from '../support/token-scan.js';
import { PullRequestsService } from '../../src/github/pull-requests.service.js';
import { totp } from '../../src/auth/totp.js';
import { RepositoriesService } from '../../src/repositories/repositories.service.js';
import { drainGithubSync, waitingGithubSyncJobIds } from '../support/drain-queue.js';
import type { FakeGithub } from '../support/fake-github.js';
import type { Infra, TestApp } from './harness.js';
import { login } from './harness.js';
import { BASE, H, usePrHarness } from './pr-harness.js';

/**
 * M4b (IN-79): the github.pr.ensure effect of T5 pushes the task branch through the executor and opens the pull
 * request, then T6 moves the task to PR_OPEN. The executor is a fake HTTP server; GitHub is FakeGithub.
 */
const h = usePrHarness();
let t: TestApp;
let fake: FakeGithub;
let infra: Infra;
let po: Actor;
beforeAll(() => {
  ({ t, fake, infra, po } = h);
});
const { seen, heads, q, relay, deliver, taskRow, pushes, completedTask, repoIdOf } = h;

describe('pull request ensure (IN-79)', () => {
  it('the github.pr.ensure effect only enqueues: the relay tick neither pushes nor calls GitHub, and draining the queue opens the PR', async () => {
    const { task } = await completedTask();
    fake.reset();
    seen.length = 0;
    await relay();
    expect(pushes()).toHaveLength(0);
    expect(fake.requests.filter((r) => r.path.includes('/pulls'))).toHaveLength(0);
    expect(await waitingGithubSyncJobIds(t)).toContain(`ensure-${task.id}`);
    await drainGithubSync(t);
    expect((await taskRow(task.id)).status).toBe('PR_OPEN');
  });

  it('two relays of the same effect leave one waiting job', async () => {
    const { task } = await completedTask();
    await relay();
    await t.app.get(GithubSyncQueue).add({ kind: 'ensure', taskId: task.id });
    expect((await waitingGithubSyncJobIds(t)).filter((id) => id === `ensure-${task.id}`)).toHaveLength(1);
    await drainGithubSync(t);
  });

  it('IMPLEMENTATION_COMPLETE on a GitHub repository pushes the head with a contents:write token limited to the repository, opens a PR to the default branch and moves the task to PR_OPEN', async () => {
    const { task, repo, workspace, runId } = await completedTask();
    fake.reset();
    await deliver();
    const [push] = pushes();
    expect(push?.body).toMatchObject({ branch: workspace.branch, expectedLocalSha: H, defaultBranch: 'main', protectedBranches: [] });
    expect(String(push!.body!.token)).toMatch(/^ghs_/);
    const pushToken = fake.minted.find((m) => m.token === push!.body!.token);
    expect(pushToken?.body).toEqual({ repository_ids: [repoIdOf(repo.full)], permissions: { contents: 'write' } });
    const prs = fake.pulls.filter((p) => p.repo === repo.full);
    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatchObject({ head: { ref: workspace.branch, sha: H }, base: { ref: 'main' }, title: `${task.key}: Add invoice CSV export`, maintainer_can_modify: false });
    expect(prs[0]!.body).toContain(`## ${task.key} — Add invoice CSV export`);
    expect(prs[0]!.body).toContain('| unit | `ccccccc` | ✅ 12 passed, 0 failed |');
    expect(prs[0]!.body).toContain('- [x] AC1 has a header row — evidence: export.spec.ts');
    const prMint = fake.minted.find((m) => (m.body as { permissions: Record<string, string> }).permissions.pull_requests === 'write');
    expect(prMint?.body).toMatchObject({ repository_ids: [repoIdOf(repo.full)] });
    const rows = await q<{ id: string; state: string; head_sha: string; number: number; author_agent_id: string; head_branch: string; base_branch: string }>('SELECT * FROM pull_requests WHERE task_id = $1', [task.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: 'open', head_sha: H, number: prs[0]!.number, head_branch: workspace.branch, base_branch: 'main' });
    const [author] = await q<{ key: string }>('SELECT a.key FROM agents a WHERE a.id = $1', [rows[0]!.author_agent_id]);
    expect(author?.key).toBeTruthy();
    expect(await q('SELECT sha, run_id FROM pr_commits WHERE pull_request_id = $1', [rows[0]!.id])).toEqual([{ sha: H, run_id: runId }]);
    expect((await taskRow(task.id)).status).toBe('PR_OPEN');
    const [t6] = await q<{ actor: { type: string } }>("SELECT actor FROM task_transitions WHERE task_id = $1 AND to_status = 'PR_OPEN'", [task.id]);
    expect(t6?.actor).toMatchObject({ type: 'system', component: 'github-sync' });
  });

  it('the provisioning request of a GitHub repository carries a contents:read token for the fetch', async () => {
    fake.reset();
    seen.length = 0;
    const { workspace } = await completedTask();
    const provision = seen.find((s) => s.method === 'POST' && s.path === '/v1/admin/workspaces' && s.body?.workspaceId === workspace.id);
    expect(String(provision?.body?.token)).toMatch(/^ghs_/);
    const mint = fake.minted.find((m) => m.token === provision!.body!.token);
    expect((mint?.body as { permissions: unknown }).permissions).toEqual({ contents: 'read' });
  });

  it('ensure run twice (outbox retry) creates one PR and one row', async () => {
    const { task, repo } = await completedTask();
    const prs = t.app.get(PullRequestsService);
    await Promise.all([prs.ensure(task.id), prs.ensure(task.id)]);
    await prs.ensure(task.id);
    expect(fake.pulls.filter((p) => p.repo === repo.full)).toHaveLength(1);
    expect(await q('SELECT 1 FROM pull_requests WHERE task_id = $1', [task.id])).toHaveLength(1);
    expect((await taskRow(task.id)).status).toBe('PR_OPEN');
  });

  it('a PR that already exists for the branch (created on GitHub before our row) is adopted and its body updated', async () => {
    const { task, repo, workspace } = await completedTask();
    const adopted = 900 + h.nextSeq();
    fake.pulls.push({
      number: adopted, node_id: 'PR_x', html_url: `https://github.com/${repo.full}/pull/9`, title: 'old', body: 'old body', state: 'open', draft: false, merged: false,
      maintainer_can_modify: false, repo: repo.full, head: { ref: workspace.branch, sha: H, label: `acme:${workspace.branch}` }, base: { ref: 'main', sha: BASE },
    });
    await deliver();
    const prs = fake.pulls.filter((p) => p.repo === repo.full);
    expect(prs).toHaveLength(1);
    expect(prs[0]!.body).toContain('### Tests executed');
    expect(prs[0]!.title).toBe(`${task.key}: Add invoice CSV export`);
    expect(await q('SELECT number FROM pull_requests WHERE task_id = $1', [task.id])).toEqual([{ number: adopted }]);
    expect((await taskRow(task.id)).status).toBe('PR_OPEN');
  });

  it('GitHub 502 on PR creation → the effect throws (retried); a later retry succeeds without a second push of a new SHA', async () => {
    const { task, repo } = await completedTask();
    const prs = t.app.get(PullRequestsService);
    const before = fake.pulls.length;
    fake.failWhen('POST', /\/pulls$/, 502, 10);
    await expect(prs.ensure(task.id)).rejects.toThrow();
    fake.failWhen('POST', /\/pulls$/, 502, 0);
    expect(fake.pulls.length).toBe(before);
    expect((await taskRow(task.id)).status).toBe('IMPLEMENTATION_COMPLETE');
    await prs.ensure(task.id);
    expect(fake.pulls.filter((p) => p.repo === repo.full)).toHaveLength(1);
    const shas = pushes().map((p) => p.body!.expectedLocalSha);
    expect(new Set(shas)).toEqual(new Set([H]));
    expect((await taskRow(task.id)).status).toBe('PR_OPEN');
  });

  describe('IN-163: a workflow change goes through the Product Owner', () => {
    const CI = { path: '.github/workflows/ci.yml', change: 'added', blobSha: 'b'.repeat(40), content: 'on: push\n', truncated: false };
    const changes = { baseSha: BASE, headSha: H, files: [CI], diff: '+on: push\n', diffTruncated: false };
    const refuse = () => h.answerNextPush({ status: 409, code: 'WORKFLOWS_CHANGED', detail: "a commit changes .github/workflows; the change needs the Product Owner's approval" });
    const pending = (taskId: string) => q<{ id: string; status: string; bound_sha: string; summary: string; details: Record<string, unknown> }>(
      "SELECT id, status, bound_sha, summary, details FROM approvals WHERE subject_id = $1 AND kind = 'sensitive_operation' ORDER BY created_at", [taskId]);
    const grantWorkflows = (on: boolean) => {
      const perms = fake.installations[0]!.permissions;
      if (on) perms.workflows = 'write';
      else delete perms.workflows;
    };
    afterEach(() => grantWorkflows(false));
    let owner: Awaited<ReturnType<typeof login>> | undefined;
    // Later tests log in without a code: the enrolment ends with this block.
    afterAll(() => q('UPDATE users SET totp_enabled_at = NULL, totp_secret_enc = NULL'));
    let secret = '';
    /** The PO approves with a fresh TOTP code, as the dashboard does (sensitive operations need step-up). */
    const approve = async (id: string) => {
      if (!owner) {
        owner = await login(t);
        secret = (await owner.agent.post('/api/v1/auth/totp/enroll').set('x-csrf-token', owner.csrf)).body.secret as string;
        expect((await owner.agent.post('/api/v1/auth/totp/verify').set('x-csrf-token', owner.csrf).send({ code: totp(secret) })).status).toBe(204);
      }
      const res = await owner.agent.post(`/api/v1/approvals/${id}/approve`).set('x-csrf-token', owner.csrf).send({ totpCode: totp(secret) });
      expect(res.status).toBe(200);
    };

    it('the refusal asks the PO with the files and the diff; approving pushes exactly that change with a workflows token', async () => {
      grantWorkflows(true);
      const { task } = await completedTask();
      h.answerWorkflowChanges(changes);
      refuse();
      await deliver();
      const row = await taskRow(task.id);
      expect(row.status).toBe('BLOCKED');
      expect(row.blocked_reason).toMatch(/^PR_POLICY: WORKFLOWS_CHANGED .*Product Owner/);
      const [ask] = await pending(task.id);
      expect(ask).toMatchObject({ status: 'pending', bound_sha: H });
      expect(ask!.summary).toContain('.github/workflows/ci.yml');
      expect(ask!.details).toMatchObject({ operation: 'workflow_change', headSha: H, files: [CI], diff: '+on: push\n' });

      await approve(ask!.id);
      await deliver();
      await deliver(); // the lift, then the push it enqueues (IN-164)
      const push = pushes().at(-1)!;
      expect(push.body).toMatchObject({ expectedLocalSha: H, approvedWorkflowFiles: [{ path: CI.path, blobSha: CI.blobSha }] });
      expect(fake.minted.find((m) => m.token === push.body!.token)?.body).toMatchObject({ permissions: { contents: 'write', workflows: 'write' } });
      expect((await taskRow(task.id)).status).toBe('PR_OPEN');
    });

    it('without the Workflows permission on the GitHub App, the approved push blocks and names the setting', async () => {
      const { task } = await completedTask();
      h.answerWorkflowChanges(changes);
      refuse();
      await deliver();
      const [ask] = await pending(task.id);
      await approve(ask!.id);
      await deliver();
      await deliver(); // the lift, then the push it enqueues (IN-164)
      const row = await taskRow(task.id);
      expect(row.status).toBe('BLOCKED');
      expect(row.blocked_reason).toMatch(/^PR_POLICY: WORKFLOWS_PERMISSION .*Workflows/);
    });

    it('a new refusal for other content supersedes the pending approval', async () => {
      const { task } = await completedTask();
      h.answerWorkflowChanges(changes);
      refuse();
      await deliver();
      await q("UPDATE tasks SET status = 'IMPLEMENTATION_COMPLETE', blocked_reason = NULL, status_before_block = NULL WHERE id = $1", [task.id]);
      h.answerWorkflowChanges({ ...changes, files: [{ ...CI, blobSha: 'c'.repeat(40) }] });
      refuse();
      await t.app.get(PullRequestsService).ensure(task.id);
      expect((await pending(task.id)).map((a) => [a.status, (a.details.files as { blobSha: string }[])[0]!.blobSha])).toEqual([
        ['superseded', 'b'.repeat(40)], ['pending', 'c'.repeat(40)],
      ]);
    });
  });

  it("executor WORKFLOWS_CHANGED → the task is BLOCKED with reason 'PR_POLICY: WORKFLOWS_CHANGED …' and policy.denied audited", async () => {
    const { task, repo } = await completedTask();
    h.answerNextPush({ status: 409, code: 'WORKFLOWS_CHANGED', detail: 'a commit changes .github/workflows: a human must make it' });
    await deliver();
    const row = await taskRow(task.id);
    expect(row.status).toBe('BLOCKED');
    expect(row.blocked_reason).toMatch(/^PR_POLICY: WORKFLOWS_CHANGED /);
    const [audit] = await q<{ data: Record<string, unknown> }>("SELECT data FROM audit.events WHERE action = 'policy.denied' AND subject_id = $1", [task.id]);
    expect(audit?.data).toMatchObject({ code: 'WORKFLOWS_CHANGED', operation: 'git.push' });
    expect(fake.pulls.filter((p) => p.repo === repo.full)).toHaveLength(0);
  });

  it('IN-164: the PO unblocking a task blocked at push pushes it again', async () => {
    const { task, repo } = await completedTask();
    h.answerNextPush({ status: 409, code: 'REMOTE_REJECTED', detail: 'GitHub refused the push: push declined due to repository rule violations' });
    await deliver();
    const blocked = await taskRow(task.id);
    expect(blocked.status).toBe('BLOCKED');
    const owner = await login(t);
    const res = await owner.agent.post(`/api/v1/tasks/${task.id}/transitions`).set('x-csrf-token', owner.csrf).set('if-match', `"${blocked.version}"`)
      .send({ to: 'IMPLEMENTATION_COMPLETE', reason: 'The repository rule was removed.' });
    expect(res.status).toBe(200);
    await deliver();
    expect(pushes()).toHaveLength(2);
    expect(fake.pulls.filter((p) => p.repo === repo.full)).toHaveLength(1);
    expect((await taskRow(task.id)).status).toBe('PR_OPEN');
  });

  it("executor CONFLICT → BLOCKED with 'PR_POLICY: CONFLICT …'", async () => {
    const { task } = await completedTask();
    h.answerNextPush({ status: 409, code: 'CONFLICT', detail: 'the remote branch has commits this workspace does not have' });
    await deliver();
    const row = await taskRow(task.id);
    expect(row.status).toBe('BLOCKED');
    expect(row.blocked_reason).toMatch(/^PR_POLICY: CONFLICT the remote branch/);
  });

  it("a repository disabled after T5 → nothing pushed, BLOCKED 'PR_POLICY: repository disabled'", async () => {
    const { task, repo } = await completedTask();
    await t.app.get(RepositoriesService).disable(repo.id, po);
    await deliver();
    expect(pushes()).toHaveLength(0);
    const row = await taskRow(task.id);
    expect(row.status).toBe('BLOCKED');
    expect(row.blocked_reason).toBe('PR_POLICY: repository disabled');
  });

  it('a local repository → no executor push or GitHub call; the task stays IMPLEMENTATION_COMPLETE', async () => {
    const { task } = await completedTask({ local: true });
    fake.reset();
    seen.length = 0;
    await deliver();
    expect(pushes()).toHaveLength(0);
    expect(fake.requests).toHaveLength(0);
    expect((await taskRow(task.id)).status).toBe('IMPLEMENTATION_COMPLETE');
  });

  it("the push uses the head T5 verified, not the executor's current head (final review I-5)", async () => {
    const { task, workspace } = await completedTask();
    heads[workspace.id] = 'd'.repeat(40); // a commit after T5
    await deliver();
    expect(pushes().map((x) => x.body!.expectedLocalSha)).toEqual([H]);
    expect((await taskRow(task.id)).status).toBe('PR_OPEN');
  });

  it("a permanent GitHub refusal (422 'No commits between') blocks the task instead of retrying (final review I-4)", async () => {
    const { task } = await completedTask();
    fake.failWhen('POST', /\/pulls$/, 422, 1);
    await deliver();
    fake.failWhen('POST', /\/pulls$/, 422, 0);
    const row = await taskRow(task.id);
    expect(row.status).toBe('BLOCKED');
    expect(row.blocked_reason).toMatch(/^PR_POLICY: GITHUB_422 /);
  });

  it('GET /tasks/{id}/pull-request returns the row; 404 before one exists', async () => {
    const { task, repo, workspace } = await completedTask();
    const { agent } = await login(t);
    expect((await agent.get(`/api/v1/tasks/${task.id}/pull-request`)).status).toBe(404);
    await deliver();
    const res = await agent.get(`/api/v1/tasks/${task.id}/pull-request`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ taskId: task.id, state: 'open', headSha: H, headBranch: workspace.branch, baseBranch: 'main', draft: false });
    expect(res.body.url).toContain(`github.com/${repo.full}/pull/`);
  });

  it("GET /pull-requests/{id}/diff returns GitHub's diff with a contents:read token and no token in the body", async () => {
    const { task, repo } = await completedTask();
    await deliver();
    const [pr] = await q<{ id: string; number: number }>('SELECT id, number FROM pull_requests WHERE task_id = $1', [task.id]);
    fake.diffs[`${repo.full}#${pr!.number}`] = 'diff --git a/src/export.ts b/src/export.ts\n+export {};\n';
    fake.reset();
    const { agent } = await login(t);
    const res = await agent.get(`/api/v1/pull-requests/${pr!.id}/diff`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ diff: 'diff --git a/src/export.ts b/src/export.ts\n+export {};\n', truncated: false });
    const call = fake.requests.find((r) => r.path === `/repos/${repo.full}/pulls/${pr!.number}`);
    const minted = fake.minted.find((m) => call?.authorization === `token ${m.token}`);
    expect((minted?.body as { permissions: unknown }).permissions).toEqual({ contents: 'read', pull_requests: 'read' });
    expect(JSON.stringify(res.body)).not.toContain('ghs_');
  });

  it('a diff over 2 MiB is truncated', async () => {
    const { task, repo } = await completedTask();
    await deliver();
    const [pr] = await q<{ id: string; number: number }>('SELECT id, number FROM pull_requests WHERE task_id = $1', [task.id]);
    fake.diffs[`${repo.full}#${pr!.number}`] = 'x'.repeat(3 * 1024 * 1024);
    const { agent } = await login(t);
    const res = await agent.get(`/api/v1/pull-requests/${pr!.id}/diff`);
    expect(res.status).toBe(200);
    expect(res.body.truncated).toBe(true);
    expect(res.body.diff.length).toBe(2 * 1024 * 1024);
  });

  it('no token appears in outbox_events, audit.events, run_events, pull_requests, tasks or the logs after the file', async () => {
    for (const table of ['outbox_events', 'audit.events', 'run_events', 'pull_requests', 'tasks', 'workspaces', 'task_transitions']) {
      const { rows } = await infra.ownerPool.query(`SELECT count(*)::int AS n FROM ${table} x WHERE strpos(x::text, 'ghs_') > 0`);
      expect(rows[0].n, table).toBe(0);
    }
    expect(t.logs.lines.some((l) => /ghs_[A-Za-z0-9]{20,}/.test(l))).toBe(false);
  });
});

describe('after the whole file', () => {
  it('no installation token in any table, the github-sync job data or the logs (M4 AC 4)', async () => {
    expect(fake.everMinted.length).toBeGreaterThan(5);
    const jobs = JSON.stringify((await t.app.get<Queue>(GITHUB_SYNC_QUEUE).getJobs()).map((j) => j.data));
    expect(await scanForTokens(infra.ownerPool, fake.everMinted, { logs: t.logs.lines.join('\n'), 'redis:github-sync': jobs })).toEqual([]);
  });
});
