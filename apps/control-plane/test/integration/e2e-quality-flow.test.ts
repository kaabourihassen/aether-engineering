import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ArchitectureProposal, ProjectPlan, TaskBreakdown } from '@aether/contracts';
import request from 'supertest';
import { registeredSecrets } from '../../src/common/redaction.js';
import { SchedulerService } from '../../src/scheduler/scheduler.service.js';
import { drainGithubSync } from '../support/drain-queue.js';
import { login, OWNER } from './harness.js';
import { fixture, Po, SAMPLE_REQUIREMENTS } from './planning-sim.js';
import { claim, complete, runToCompletion } from './runtime-sim.js';
import { H, usePrHarness } from './pr-harness.js';
import { type OpenApiDoc, sweepGetRoutes } from './secret-sweep.js';

/**
 * M5 AC 1 (IN-111): one fixture repository from a requirement to a pending merge approval. The platform is the real
 * control plane; GitHub and the executor are the in-process fakes every M4/M5 test uses (no GitHub App is registered),
 * and each agent's completion is its contract fixture or a minimal report (agents are simulated; their live behaviour
 * is covered by the agent evals). The PO only sets the project up, submits the requirement and decides approvals.
 */
const h = usePrHarness();
const { q, deliver, taskRow } = h;
const DIFF = 'diff --git a/src/products/products.sql b/src/products/products.sql\n--- /dev/null\n+++ b/src/products/products.sql\n@@ -0,0 +1 @@\n+CREATE TABLE products (id uuid primary key);\n';
const runsOf = (taskId: string, purpose: string) =>
  q<{ id: string }>('SELECT id FROM agent_runs WHERE task_id = $1 AND purpose = $2 ORDER BY queued_at', [taskId, purpose]);
async function finish(runId: string, output: object, schema: string, token?: string) {
  const res = await complete(h.t, runId, token ?? (await claim(h.t, runId)), output as never, schema);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await h.relay();
  await drainGithubSync(h.t);
}

describe('the quality flow end to end on a fixture repository (M5 AC 1)', () => {
  it('requirement → plan → tasks → PR → review → QA → merge approval request, with no human action besides approvals', async () => {
    const { agent, csrf } = await login(h.t);
    const po = new Po(h.t, h.infra, agent, csrf);
    // Setup by the PO: a project and its GitHub repository.
    const projectId = await po.project();
    const repo = await h.githubRepo(projectId);
    // Everything audited after the setup, by sequence: a JS Date (ms) can sort before a row of the same millisecond (µs).
    const since = Number((await q<{ s: string | null }>('SELECT max(seq) AS s FROM audit.events'))[0]!.s ?? 0);
    // The requirement.
    const submitted = await po.submit(projectId, SAMPLE_REQUIREMENTS);
    expect(submitted.status, JSON.stringify(submitted.body)).toBeLessThan(300);

    // PM → plan approval → TL architecture → ADR approvals → breakdown.
    await runToCompletion(h.t, (await po.runs(projectId, 'project-manager'))[0]!.id, fixture<ProjectPlan>('ProjectPlan.sample-shop') as never, 'outputs/ProjectPlan@1');
    const [plan] = await po.approvals(projectId, 'plan');
    expect((await po.post(`/api/v1/approvals/${plan!.id}/approve`)).status).toBe(200);
    const [architecture] = (await po.runs(projectId, 'tech-lead')).filter((r) => r.purpose === 'architecture');
    await runToCompletion(h.t, architecture!.id, fixture<ArchitectureProposal>('ArchitectureProposal.sample-shop') as never, 'outputs/ArchitectureProposal@1');
    for (const a of await po.approvals(projectId, 'architecture')) expect((await po.post(`/api/v1/approvals/${a.id}/approve`)).status).toBe(200);
    const [breakdown] = (await po.runs(projectId, 'tech-lead')).filter((r) => r.purpose === 'breakdown');
    await runToCompletion(h.t, breakdown!.id, { ...fixture<TaskBreakdown>('TaskBreakdown.sample-shop'), storyId: breakdown!.task_id }, 'outputs/TaskBreakdown@1');
    const [task] = await q<{ id: string; status: string; repository_id: string }>(
      "SELECT id, status, repository_id FROM tasks WHERE project_id = $1 AND kind = 'task' AND status = 'READY'", [projectId]);
    expect(task).toMatchObject({ repository_id: repo.id });

    // The scheduler assigns it and the workspace is provisioned; the developer's run commits H with a green suite.
    await h.t.app.get(SchedulerService).tick();
    await h.relay();
    const [ws] = await q<{ id: string; branch: string }>("SELECT id, branch FROM workspaces WHERE task_id = $1 AND mode = 'write'", [task!.id]);
    h.bindWorkspace(ws!.id, repo.full, ws!.branch);
    h.setHead(ws!.id, H);
    const [dev] = await runsOf(task!.id, 'implementation');
    const devToken = await claim(h.t, dev!.id);
    await h.testRun(ws!.id, 'unit', H);
    const criteria = await q<{ id: string }>('SELECT id FROM acceptance_criteria WHERE task_id = $1 ORDER BY position', [task!.id]);
    await finish(dev!.id, {
      taskId: task!.id, branch: ws!.branch, headSha: H, objective: 'Products table', summary: 'Adds the migration',
      filesChanged: [{ path: 'src/products/products.sql', changeType: 'added', purpose: 'table' }], technicalDecisions: [], testsExecuted: [],
      acceptanceCriteria: criteria.map((c) => ({ criterionId: c.id, status: 'met', evidence: 'products.spec.ts' })),
      addressedFindings: [], knownLimitations: [], newDependencies: [],
    }, 'outputs/ImplementationReport@1', devToken);

    // The platform pushes the branch and opens the PR (T6), then the review job.
    await deliver();
    const [pr] = await q<{ id: string; number: number; head_sha: string }>('SELECT id, number, head_sha FROM pull_requests WHERE task_id = $1', [task!.id]);
    expect(pr).toMatchObject({ head_sha: H });
    h.fake.diffs[`${repo.full}#${pr!.number}`] = DIFF;
    await deliver();
    const [review] = await runsOf(task!.id, 'review');
    await finish(review!.id, { pullRequestId: pr!.id, headSha: H, outcome: 'APPROVED', summary: 'Correct.', criteriaAssessment: [], findings: [] }, 'outputs/ReviewReport@1');
    const [qa] = await runsOf(task!.id, 'qa');
    const qaToken = await claim(h.t, qa!.id);
    const evidence = await h.testRun(ws!.id, 'unit', H, 0, qa!.id);
    await finish(qa!.id, {
      pullRequestId: pr!.id, headSha: H, verdict: 'PASSED', regressions: [], flaky: [], bugReports: [],
      scenarios: criteria.map((c) => ({ criterionId: c.id, name: 'table', steps: ['npm test'], expected: 'ok', actual: 'ok', status: 'pass', testRunId: evidence })),
    }, 'outputs/QAReport@1', qaToken);

    // The merge approval request, bound to the head, awaits the PO.
    expect((await taskRow(task!.id)).status).toBe('AWAITING_HUMAN_APPROVAL');
    const merge = await q<{ status: string; bound_sha: string }>("SELECT status, bound_sha FROM approvals WHERE subject_id = $1 AND kind = 'merge'", [task!.id]);
    expect(merge).toEqual([{ status: 'pending', bound_sha: H }]);
    expect(h.fake.pulls.filter((p) => p.head.ref === ws!.branch)).toHaveLength(1);
    const path = await q<{ to_status: string }>('SELECT to_status FROM task_transitions WHERE task_id = $1 ORDER BY occurred_at, id', [task!.id]);
    expect(path.map((p) => p.to_status)).toEqual([
      'PLANNING', 'READY', 'ASSIGNED', 'IN_PROGRESS', 'IMPLEMENTATION_COMPLETE', 'PR_OPEN', 'IN_REVIEW', 'REVIEW_APPROVED',
      'QA_IN_PROGRESS', 'QA_PASSED', 'AWAITING_HUMAN_APPROVAL',
    ]);
    // No human moved the task; every human decision after the requirement was an approval.
    expect(await q("SELECT 1 FROM task_transitions WHERE task_id = $1 AND actor->>'type' = 'human'", [task!.id])).toHaveLength(0);
    const human = await q<{ action: string; subject_id: string; data: { runId?: string } }>(
      "SELECT action, subject_id, data FROM audit.events WHERE project_id = $1 AND actor->>'type' = 'human' AND seq > $2 ORDER BY seq", [projectId, since]);
    // The requirement itself: its draft, its submission and the PM run the submission starts in the same transaction.
    const pmRun = human.find((e) => e.action === 'requirements.submitted')?.data.runId;
    expect(pmRun).toBeDefined();
    const decisions = human.filter((e) => !['requirements.draft_created', 'requirements.submitted'].includes(e.action) && !(e.action === 'run.created' && e.subject_id === pmRun));
    expect(decisions.length).toBeGreaterThan(0);
    expect(decisions.filter((e) => !e.action.startsWith('approval.'))).toEqual([]);
  });

  // M6 AC 4 (IN-119): with the database the flow above left behind, every public GET route answers without a secret.
  it('no API response carries a secret or token value (M6 AC 4)', async () => {
    const openapi = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'openapi.json'), 'utf8')) as OpenApiDoc;
    const one = async (sql: string) => {
      const [row] = await q<{ v: string }>(sql);
      expect(row, sql).toBeDefined();
      return row!.v;
    };
    const projectId = await one('SELECT id::text AS v FROM projects ORDER BY created_at DESC LIMIT 1');
    const runId = await one("SELECT id::text AS v FROM agent_runs WHERE purpose = 'qa' ORDER BY queued_at DESC LIMIT 1");
    const runtimeToken = h.t.config.serviceTokens.agentRuntime;
    // Rows the flow does not make, each holding a secret where the API must not serve it: a dead letter whose job
    // payload carries the runtime token, a tool call, and an artifact whose bytes are served.
    await q("INSERT INTO dead_letters (id, queue, job_id, payload, error, attempts) VALUES ($1, 'agent-runs', $2, $3, 'boom', 3)",
      [randomUUID(), runId, JSON.stringify({ runId, token: runtimeToken })]);
    const toolCallId = randomUUID();
    await q("INSERT INTO run_events (run_id, id, step, type, payload, occurred_at) VALUES ($1, $2, 9, 'tool_call_started', $3, now())",
      [runId, randomUUID(), JSON.stringify({ toolCallId, tool: 'fs.read', inputDigest: `sha256:${'a'.repeat(64)}` })]);
    const bytes = Buffer.from('suite passed\n');
    const sha = createHash('sha256').update(bytes).digest('hex');
    h.artifacts[sha] = bytes;
    const artifactId = randomUUID();
    await q("INSERT INTO artifacts (id, project_id, run_id, kind, media_type, size_bytes, sha256, storage_path) VALUES ($1, $2, $3, 'test_log', 'text/plain', $4, $5, $6)",
      [artifactId, projectId, runId, bytes.length, sha, `artifacts/${sha}`]);

    const sample = (table: string, order = 'created_at') => one(`SELECT id::text AS v FROM ${table} ORDER BY ${order} DESC LIMIT 1`);
    const samples: Record<string, string> = {
      'projects.id': projectId,
      'runs.id': runId,
      'tasks.id': await one('SELECT task_id::text AS v FROM pull_requests ORDER BY created_at DESC LIMIT 1'), // the task with the PR
      'pull-requests.id': await sample('pull_requests'),
      'approvals.id': await sample('approvals'),
      'qa-reports.id': await sample('qa_reports'),
      'test-runs.id': await sample('test_runs'),
      'repositories.id': await sample('repositories'),
      'artifacts.id': artifactId,
      key: 'qa-engineer',
      installationId: '301',
      toolCallId,
    };

    // Known values: every secret the app loaded, the owner's password, and the credentials the database holds.
    const agent = request.agent(h.t.app.getHttpServer());
    const loggedIn = await agent.post('/api/v1/auth/login').send({ email: OWNER.email, password: OWNER.password });
    expect(loggedIn.status).toBe(200);
    const cookies = ([] as string[]).concat(loggedIn.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]!.split('=').slice(1).join('='));
    const stored = await q<{ v: string }>(
      "SELECT password_hash AS v FROM users UNION ALL SELECT encode(token_hash, 'hex') FROM user_sessions UNION ALL SELECT encode(totp_secret_enc, 'base64') FROM users WHERE totp_secret_enc IS NOT NULL");
    const known = [...registeredSecrets(), OWNER.password, ...cookies, ...stored.map((r) => r.v)];
    expect(known.length).toBeGreaterThan(5);

    const { checked, hits } = await sweepGetRoutes({ http: agent, openapi, samples, known, skip: [/^\/api\/v1\/stream\//] });
    const gets = Object.keys(openapi.paths).filter((p) => openapi.paths[p]!.get && p.startsWith('/api/v1/') && !p.startsWith('/api/v1/stream/'));
    expect(checked).toEqual(gets.sort());
    // A failing route's server-side error, for the assertion message.
    const errors = h.t.logs.text().split('\n').filter((l) => /"level":(50|60)/.test(l)).map((l) => l.slice(0, 600));
    expect(hits, errors.join('\n')).toEqual([]);
  });

  it('the sweep fails closed on a path parameter it has no sample for', async () => {
    const http = request.agent(h.t.app.getHttpServer());
    await expect(sweepGetRoutes({ http, openapi: { paths: { '/api/v1/x/{nope}': { get: {} } } }, samples: {}, known: [] })).rejects.toThrow(/no sample for nope/);
  });
});

