import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Actor } from '../../src/audit/audit-hash.js';
import { DB, type Db } from '../../src/database/database.module.js';
import { OutboxRelay } from '../../src/outbox/outbox.relay.js';
import { ProjectsService } from '../../src/projects/projects.service.js';
import { RepositoriesService } from '../../src/repositories/repositories.service.js';
import { RunsService } from '../../src/runs/runs.service.js';
import { SchedulerService } from '../../src/scheduler/scheduler.service.js';
import { TasksService } from '../../src/tasks/tasks.service.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { drainGithubSync } from '../support/drain-queue.js';
import { FakeGithub } from '../support/fake-github.js';
import { bearer, createOwner, type Infra, OWNER, startApp, startInfra, type TestApp, usage } from './harness.js';
import { claim } from './runtime-sim.js';

/**
 * The M4b/M4c pull request test bed: a fake executor HTTP server (provision, git state, push), FakeGithub with
 * installation 301, a started app, and helpers that drive a task to IMPLEMENTATION_COMPLETE. Call `usePrHarness()`
 * at the top of a test file: it registers the hooks; its fields are set once `beforeAll` has run.
 */
export interface Seen { method: string; path: string; body: Record<string, unknown> | undefined }
export const H = 'c'.repeat(40);
export const BASE = 'b'.repeat(40);
export const PROFILE = { sandboxImage: 'node', install: { argv: ['npm', 'ci'] }, suites: { unit: { argv: ['npm', 'test'] } } };
export const githubEnv = (f: FakeGithub) => ({
  GITHUB_APP_ID: String(f.appId), GITHUB_APP_SLUG: 'aether-test', GITHUB_APP_PRIVATE_KEY: f.privateKeyPem,
  GITHUB_WEBHOOK_SECRET: 'whsec-'.padEnd(40, 'x'), GITHUB_API_URL: f.url,
});

export function usePrHarness() {
const seen: Seen[] = [];
const heads: Record<string, string> = {};
/** Artifact bytes the fake executor serves at GET /v1/admin/artifacts/{sha} (M6c download route). */
const artifacts: Record<string, Buffer> = {};
/** The next push answers with this (status, problem code) instead of succeeding. */
let pushAnswer: { status: number; code: string; detail: string } | null = null;
/** Runs once while the next push is in flight (after GitHub has the commit, before the executor answers). */
let duringPush: (() => Promise<unknown>) | null = null;
const branchOf: Record<string, { full: string; branch: string }> = {};
let executor: Server;
/** IN-149: what the fake executor answers to git:update-base (null: 404, as an executor without the route). */
let updateBaseAnswer: Record<string, unknown> | null = null;
let workflowChanges: Record<string, unknown> = {};
let infra: Infra;
let fake: FakeGithub;
let t: TestApp;
let po: Actor;
let seq = 0;
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await infra.ownerPool.query(text, params)).rows as T[];

const readBody = (req: IncomingMessage) =>
  new Promise<Record<string, unknown> | undefined>((resolve) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined));
  });

beforeAll(async () => {
  executor = createServer((req, res) => {
    void readBody(req).then(async (body) => {
      seen.push({ method: req.method!, path: req.url!, body });
      const json = (status: number, b?: unknown) => {
        res.writeHead(status, { 'content-type': status < 300 ? 'application/json' : 'application/problem+json' });
        res.end(b === undefined ? undefined : JSON.stringify(b));
      };
      const artifact = /^\/v1\/admin\/artifacts\/([0-9a-f]{64})$/.exec(req.url!);
      if (req.method === 'GET' && artifact) {
        const bytes = artifacts[artifact[1]!];
        if (!bytes) return json(404, { type: 'about:blank', title: 'Not found', status: 404, code: 'NOT_FOUND' });
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        return res.end(bytes);
      }
      const git = /^\/v1\/admin\/workspaces\/([^/]+)\/git$/.exec(req.url!);
      if (req.method === 'GET' && git) {
        return json(200, { branch: branchOf[git[1]!]?.branch ?? 'x', headSha: heads[git[1]!] ?? BASE, baseSha: BASE, ahead: 1, dirty: false, files: [], truncated: false });
      }
      if (req.method === 'POST' && /^\/v1\/admin\/workspaces\/([^/]+)\/git:update-base$/.test(req.url!)) {
        return updateBaseAnswer ? json(200, updateBaseAnswer) : json(404, { type: 'about:blank', title: 'Not found', status: 404, code: 'NOT_FOUND' });
      }
      if (req.method === 'GET' && /^\/v1\/admin\/workspaces\/([^/]+)\/workflow-changes\?headSha=[0-9a-f]{40}$/.test(req.url!)) {
        return json(200, workflowChanges);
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
        const hook = duringPush;
        duringPush = null;
        await hook?.();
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
    { id: 301, account: { login: 'acme', type: 'Organization' }, permissions: { metadata: 'read', contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read', issues: 'read' }, events: ['push', 'pull_request'], repository_selection: 'selected' },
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

/** A signed test run record on a head; returns its id. `exitCode` other than 0 is a failing run (M5b). */
async function testRun(workspaceId: string, suite: string, headSha: string, exitCode = 0, byRunId?: string): Promise<string> {
  const [ws] = await q<{ task_id: string; project_id: string }>('SELECT w.task_id, t.project_id FROM workspaces w JOIN tasks t ON t.id = w.task_id WHERE w.id = $1', [workspaceId]);
  // `byRunId`: the agent run that ran the suite (a QA run's own evidence, M5b); otherwise a throwaway echo run.
  const run = byRunId ? { id: byRunId } : await t.app.get<Db>(DB).transaction((tx) => t.app.get(RunsService).createForWorkflow(tx, {
    agentKey: 'echo', purpose: 'test', input: {}, projectId: ws!.project_id, taskId: ws!.task_id, idempotencyKey: `pr-evidence:${++seq}`,
  }, { type: 'system', component: 'test' }));
  return q(
    `INSERT INTO test_runs (id, workspace_id, run_id, head_sha, suite, argv, sandbox_image, exit_code, passed, failed, skipped, duration_ms, executor_signature, started_at, timed_out, dirty, scripts_changed, fresh_install, record)
     VALUES (gen_random_uuid(), $1, $4, $2, $3, ARRAY['npm','test'], 'aether/sandbox-node:0.1.0', $5, 12, $6, 0, 10, 'sig', now(), false, false, false, true, '{}') RETURNING id`,
    [workspaceId, headSha, suite, run!.id, exitCode, exitCode === 0 ? 0 : 1],
  ).then((rows) => (rows[0] as { id: string }).id);
}


  return {
    get t() { return t; },
    get fake() { return fake; },
    get infra() { return infra; },
    get po() { return po; },
    seen, heads, artifacts, q, relay, deliver, taskRow, pushes, completedTask, testRun, githubRepo,
    repoIdOf: (full: string) => fake.repos.find((r) => r.full_name === full)!.id,
    nextSeq: () => ++seq,
    answerUpdateBase: (a: Record<string, unknown> | null) => { updateBaseAnswer = a; },
    answerNextPush: (a: { status: number; code: string; detail: string }) => { pushAnswer = a; },
    /** IN-163: what the fake executor answers for a workspace's workflow changes. */
    answerWorkflowChanges: (a: Record<string, unknown>) => { workflowChanges = a; },
    /** The head the fake executor reports for a workspace (a new commit by the developer). */
    setHead: (workspaceId: string, sha: string) => { heads[workspaceId] = sha; },
    /** Tells the fake executor which fake-GitHub repository and branch a workspace pushes to (completedTask does this itself). */
    bindWorkspace: (workspaceId: string, full: string, branch: string) => { branchOf[workspaceId] = { full, branch }; },
    onNextPush: (fn: () => Promise<unknown>) => { duringPush = fn; },
  };
}
