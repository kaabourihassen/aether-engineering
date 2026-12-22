import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Actor } from '../../src/audit/audit-hash.js';
import { DB, type Db } from '../../src/database/database.module.js';
import { GithubSyncQueue } from '../../src/github/github-sync.queue.js';
import { PullRequestsService } from '../../src/github/pull-requests.service.js';
import { OutboxRelay } from '../../src/outbox/outbox.relay.js';
import { ProjectsService } from '../../src/projects/projects.service.js';
import { RepositoriesService } from '../../src/repositories/repositories.service.js';
import { RunsService } from '../../src/runs/runs.service.js';
import { SchedulerService } from '../../src/scheduler/scheduler.service.js';
import { TasksService } from '../../src/tasks/tasks.service.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { drainGithubSync, waitingGithubSyncJobIds } from '../support/drain-queue.js';
import { FakeGithub } from '../support/fake-github.js';
import { bearer, createOwner, type Infra, login, OWNER, startApp, startInfra, type TestApp, usage } from './harness.js';
import { claim } from './runtime-sim.js';

/**
 * M4b (IN-79): the github.pr.ensure effect of T5 pushes the task branch through the executor and opens the pull
 * request, then T6 moves the task to PR_OPEN. The executor is a fake HTTP server; GitHub is FakeGithub.
 */
interface Seen { method: string; path: string; body: Record<string, unknown> | undefined }
const seen: Seen[] = [];
const heads: Record<string, string> = {};
/** The next push answers with this (status, problem code) instead of succeeding. */
let pushAnswer: { status: number; code: string; detail: string } | null = null;
const branchOf: Record<string, { full: string; branch: string }> = {};
let executor: Server;
let infra: Infra;
let fake: FakeGithub;
let t: TestApp;
let po: Actor;
let seq = 0;
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await infra.ownerPool.query(text, params)).rows as T[];
const PROFILE = { sandboxImage: 'node', install: { argv: ['npm', 'ci'] }, suites: { unit: { argv: ['npm', 'test'] } } };
const BASE = 'b'.repeat(40);
const githubEnv = (f: FakeGithub) => ({
  GITHUB_APP_ID: String(f.appId), GITHUB_APP_SLUG: 'aether-test', GITHUB_APP_PRIVATE_KEY: f.privateKeyPem,
  GITHUB_WEBHOOK_SECRET: 'whsec-'.padEnd(40, 'x'), GITHUB_API_URL: f.url,
});
const repoIdOf = (full: string) => fake.repos.find((r) => r.full_name === full)!.id;
const H = 'c'.repeat(40);

const readBody = (req: IncomingMessage) =>
  new Promise<Record<string, unknown> | undefined>((resolve) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined));
  });

beforeAll(async () => {
  executor = createServer((req, res) => {
    void readBody(req).then((body) => {
      seen.push({ method: req.method!, path: req.url!, body });
      const json = (status: number, b?: unknown) => {
        res.writeHead(status, { 'content-type': status < 300 ? 'application/json' : 'application/problem+json' });
        res.end(b === undefined ? undefined : JSON.stringify(b));
      };
      const git = /^\/v1\/admin\/workspaces\/([^/]+)\/git$/.exec(req.url!);
      if (req.method === 'GET' && git) {
        return json(200, { branch: branchOf[git[1]!]?.branch ?? 'x', headSha: heads[git[1]!] ?? BASE, baseSha: BASE, ahead: 1, dirty: false, files: [], truncated: false });
      }
      const push = /^\/v1\/admin\/workspaces\/([^/]+)\/git:push$/.exec(req.url!);
      if (req.method === 'POST' && push) {
        if (pushAnswer) {
          const a = pushAnswer;
          pushAnswer = null;
          return json(a.status, { type: 'about:blank', title: 'Push refused', status: a.status, code: a.code, detail: a.detail });
        }
        const b = branchOf[push[1]!]!;
        const sha = String(body!.expectedLocalSha);
        const created = fake.branchHeads[`${b.full}:${b.branch}`] !== sha;
        fake.setHead(b.full, b.branch, sha);
        return json(200, { remoteSha: sha, created });
      }
      if (req.method === 'DELETE') return json(204);
      const p = body as { workspaceId: string; branch: string };
      return json(200, { workspaceId: p.workspaceId, branch: p.branch, baseSha: BASE, hostPath: `/var/lib/aether/workspaces/${p.workspaceId}` });
    });
  });
  await new Promise<void>((r) => executor.listen(0, '127.0.0.1', r));
  fake = await new FakeGithub().start();
  fake.installations = [
    { id: 301, account: { login: 'acme', type: 'Organization' }, permissions: { metadata: 'read', contents: 'write', pull_requests: 'write' }, events: ['push', 'pull_request'], repository_selection: 'selected' },
  ];
  infra = await startInfra();
  t = await startApp(infra, { ...githubEnv(fake), EXECUTOR_URL: `http://127.0.0.1:${(executor.address() as AddressInfo).port}` });
  await createOwner(t);
  po = { type: 'human', userId: (await q<{ id: string }>('SELECT id FROM users WHERE email = $1', [OWNER.email]))[0]!.id };
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
  await fake?.stop();
  await new Promise((r) => executor?.close(r));
});
beforeEach(() => {
  seen.length = 0;
  pushAnswer = null;
  fake.reset();
});

const relay = () => t.app.get(OutboxRelay).tick();
/** The outbox relay, then the github-sync jobs it enqueued (IN-82). */
const deliver = async () => {
  await relay();
  await drainGithubSync(t);
};
const taskRow = async (id: string) => (await q<{ status: string; version: number; blocked_reason: string | null }>('SELECT * FROM tasks WHERE id = $1', [id]))[0]!;
const pushes = () => seen.filter((s) => s.method === 'POST' && s.path.endsWith('/git:push'));

async function githubRepo(projectId: string): Promise<{ id: string; full: string }> {
  const n = ++seq;
  const full = `acme/pr${n}`;
  fake.repos.push({ id: 7000 + n, full_name: full, default_branch: 'main', private: true, installationId: 301 });
  fake.rules[`${full}:main`] = [{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }];
  const repos = t.app.get(RepositoriesService);
  const repo = await repos.connect(projectId, { installationId: 301, githubRepoId: 7000 + n, executionProfile: PROFILE }, po);
  await repos.enable(repo.id, {}, po);
  return { id: repo.id, full };
}

/** A developer task on a repository, driven through the M3 flow to IMPLEMENTATION_COMPLETE (the ensure effect not yet run). */
async function completedTask(opts: { local?: boolean } = {}) {
  const projectId = (await t.app.get(ProjectsService).create({ key: `PR${++seq}`, name: `PR ${seq}` }, po)).id;
  const repo = opts.local
    ? { id: (await t.app.get(RepositoriesService).connect(projectId, { fullName: `local/l${seq}`, defaultBranch: 'main', enabled: true, cloneUrl: 'file:///var/lib/aether/sources/hello-node.git', executionProfile: PROFILE }, po)).id, full: '' }
    : await githubRepo(projectId);
  const task = await t.app.get(TasksService).create(projectId, {
    kind: 'task', title: 'Add invoice CSV export', requiredRole: 'backend', repositoryId: repo.id, criteria: [{ ref: 'AC1', text: 'has a header row' }],
  }, po);
  const workflow = t.app.get(WorkflowService);
  await workflow.transition({ taskId: task.id, to: 'PLANNING', actor: { type: 'system', component: 'test' }, expectedVersion: 0 });
  await workflow.transition({ taskId: task.id, to: 'READY', actor: po, expectedVersion: 1 });
  await t.app.get(SchedulerService).tick();
  await relay(); // provisions the workspace
  const [ws] = await q<{ id: string; branch: string; status: string }>("SELECT * FROM workspaces WHERE task_id = $1 AND mode = 'write'", [task.id]);
  expect(ws!.status).toBe('READY');
  branchOf[ws!.id] = { full: repo.full, branch: ws!.branch };
  heads[ws!.id] = H;
  const [run] = await q<{ id: string }>("SELECT id FROM agent_runs WHERE task_id = $1 AND purpose = 'implementation'", [task.id]);
  const token = await claim(t, run!.id);
  await testRun(ws!.id, 'unit', H);
  const [criterion] = await q<{ id: string }>('SELECT id FROM acceptance_criteria WHERE task_id = $1', [task.id]);
  const done = await t.http.post(`/internal/v1/runs/${run!.id}/complete`).set(bearer(token)).send({
    schemaVersion: '1', status: 'succeeded', handoffs: [], escalations: [], usage: usage(10), outputSchema: 'outputs/ImplementationReport@1',
    output: {
      taskId: task.id, branch: ws!.branch, headSha: H, objective: 'Export invoices', summary: 'Streams CSV', filesChanged: [{ path: 'src/export.ts', changeType: 'added', purpose: 'endpoint' }],
      technicalDecisions: [], testsExecuted: [], acceptanceCriteria: [{ criterionId: criterion!.id, status: 'met', evidence: 'export.spec.ts' }],
      addressedFindings: [], knownLimitations: [], newDependencies: [],
    },
  });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  expect((await taskRow(task.id)).status).toBe('IMPLEMENTATION_COMPLETE');
  return { task, repo, workspace: ws!, runId: run!.id };
}

async function testRun(workspaceId: string, suite: string, headSha: string) {
  const [ws] = await q<{ task_id: string; project_id: string }>('SELECT w.task_id, t.project_id FROM workspaces w JOIN tasks t ON t.id = w.task_id WHERE w.id = $1', [workspaceId]);
  const run = await t.app.get<Db>(DB).transaction((tx) => t.app.get(RunsService).createForWorkflow(tx, {
    agentKey: 'echo', purpose: 'test', input: {}, projectId: ws!.project_id, taskId: ws!.task_id, idempotencyKey: `pr-evidence:${++seq}`,
  }, { type: 'system', component: 'test' }));
  await q(
    `INSERT INTO test_runs (id, workspace_id, run_id, head_sha, suite, argv, sandbox_image, exit_code, passed, failed, skipped, duration_ms, executor_signature, started_at, timed_out, dirty, scripts_changed, fresh_install, record)
     VALUES (gen_random_uuid(), $1, $4, $2, $3, ARRAY['npm','test'], 'aether/sandbox-node:0.1.0', 0, 12, 0, 0, 10, 'sig', now(), false, false, false, true, '{}')`,
    [workspaceId, headSha, suite, run!.id],
  );
}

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
    fake.pulls.push({
      number: 900 + seq, node_id: 'PR_x', html_url: `https://github.com/${repo.full}/pull/9`, title: 'old', body: 'old body', state: 'open', draft: false, merged: false,
      maintainer_can_modify: false, repo: repo.full, head: { ref: workspace.branch, sha: H, label: `acme:${workspace.branch}` }, base: { ref: 'main', sha: BASE },
    });
    await deliver();
    const prs = fake.pulls.filter((p) => p.repo === repo.full);
    expect(prs).toHaveLength(1);
    expect(prs[0]!.body).toContain('### Tests executed');
    expect(prs[0]!.title).toBe(`${task.key}: Add invoice CSV export`);
    expect(await q('SELECT number FROM pull_requests WHERE task_id = $1', [task.id])).toEqual([{ number: 900 + seq }]);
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

  it("executor WORKFLOWS_CHANGED → the task is BLOCKED with reason 'PR_POLICY: WORKFLOWS_CHANGED …' and policy.denied audited", async () => {
    const { task, repo } = await completedTask();
    pushAnswer = { status: 409, code: 'WORKFLOWS_CHANGED', detail: 'a commit changes .github/workflows: a human must make it' };
    await deliver();
    const row = await taskRow(task.id);
    expect(row.status).toBe('BLOCKED');
    expect(row.blocked_reason).toMatch(/^PR_POLICY: WORKFLOWS_CHANGED /);
    const [audit] = await q<{ data: Record<string, unknown> }>("SELECT data FROM audit.events WHERE action = 'policy.denied' AND subject_id = $1", [task.id]);
    expect(audit?.data).toMatchObject({ code: 'WORKFLOWS_CHANGED', operation: 'git.push' });
    expect(fake.pulls.filter((p) => p.repo === repo.full)).toHaveLength(0);
  });

  it("executor CONFLICT → BLOCKED with 'PR_POLICY: CONFLICT …'", async () => {
    const { task } = await completedTask();
    pushAnswer = { status: 409, code: 'CONFLICT', detail: 'the remote branch has commits this workspace does not have' };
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
