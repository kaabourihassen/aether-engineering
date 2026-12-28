import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { hashPassword } from '../../src/auth/password.js';
import { totp } from '../../src/auth/totp.js';
import { ReviewPolicy } from '../../src/quality/review.policy.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { drainGithubSync } from '../support/drain-queue.js';
import { bearer, login, usage } from './harness.js';
import { claim, complete } from './runtime-sim.js';
import { H, usePrHarness } from './pr-harness.js';

/** M5c (IN-103..IN-105, M5 AC 5): security-sensitive PRs get a Security Engineer run whose signed scans gate T8. */
const h = usePrHarness();
const { q, deliver, taskRow, completedTask } = h;
const H2 = 'e'.repeat(40);
const SEC = 'outputs/SecurityReport@1';
const REVIEW = 'outputs/ReviewReport@1';
const SCANNERS = ['gitleaks', 'semgrep', 'osv-scanner'] as const;

const fileDiff = (path: string, line: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n+${line}\n`;
const AUTH_DIFF = fileDiff('src/middleware/auth.ts', 'exec(req.query.cmd, () => next());');
const DEP_DIFF = fileDiff('package.json', '"lodash": "4.17.15",');
const PLAIN_DIFF = fileDiff('src/export.ts', "export const csv = () => 'a,b';");
const HIGH = { ruleId: 'aether.js-command-injection', severity: 'HIGH', title: 'A shell command is built from a value that is not a literal', file: 'src/middleware/auth.ts', line: 8, cwe: 'CWE-78' };

interface Run { id: string; status: string; purpose: string; input: Record<string, unknown>; error: { code?: string } | null }
const runsOf = (taskId: string, purpose: string) =>
  q<Run>('SELECT id, status, purpose, input, error FROM agent_runs WHERE task_id = $1 AND purpose = $2 ORDER BY queued_at', [taskId, purpose]);

/** A task whose PR is open with `diff`, after the review job (T6's runs.review). */
async function underReview(diff: string) {
  const done = await completedTask();
  await deliver(); // ensure → T6
  const [pr] = await q<{ id: string; number: number }>('SELECT id, number FROM pull_requests WHERE task_id = $1', [done.task.id]);
  h.fake.diffs[`${done.repo.full}#${pr!.number}`] = diff;
  await deliver(); // runs.review → the review job
  const [review] = await runsOf(done.task.id, 'review');
  const [security] = await runsOf(done.task.id, 'security');
  return { ...done, pr: pr!, review: review!, security };
}

/** A signed scanner run as the executor registers it (the endpoint is covered by evidence.test.ts). */
async function scan(f: { workspace: { id: string }; task: { id: string } }, scanner: string, over: { runId?: string; headSha?: string; status?: string; findings?: object[] } = {}) {
  const [run] = await q<{ project_id: string }>('SELECT project_id FROM tasks WHERE id = $1', [f.task.id]);
  const runId = over.runId!;
  const artifact = randomUUID();
  await q(
    `INSERT INTO artifacts (id, project_id, run_id, kind, media_type, size_bytes, sha256, storage_path, redacted)
     VALUES ($1, $2, $3, 'scanner_report', 'application/json', 10, $4, 'artifacts/2026/12/x', true)`,
    [artifact, run!.project_id, runId, 'f'.repeat(64)],
  );
  const id = randomUUID();
  await q(
    `INSERT INTO scanner_runs (id, workspace_id, run_id, head_sha, scanner, version, exit_code, status, findings, report_artifact_id, duration_ms, executor_signature, record, started_at)
     VALUES ($1, $2, $3, $4, $5, '1.0.0', 0, $6, $7, $8, 10, 'sig', '{}', now())`,
    [id, f.workspace.id, runId, over.headSha ?? H, scanner, over.status ?? 'ok', JSON.stringify(over.findings ?? []), artifact],
  );
  return { id, scanner };
}
/** Every required scanner, ok, by the security run on H; semgrep reports `findings`. */
async function scanAll(f: Parameters<typeof scan>[0] & { security?: Run }, findings: object[] = []) {
  return Promise.all(SCANNERS.map((s) => scan(f, s, { runId: f.security!.id, findings: s === 'semgrep' ? findings : [] })));
}
const secReport = (prId: string, scans: { id: string; scanner: string }[], over: Record<string, unknown> = {}) => ({
  pullRequestId: prId, headSha: H, verdict: 'PASS',
  scannerRuns: scans.map((s) => ({ scanner: s.scanner, version: '1.0.0', artifactId: s.id, exitCode: 0 })), findings: [], ...over,
});
const codeReport = (prId: string, over: Record<string, unknown> = {}) => ({
  pullRequestId: prId, headSha: H, outcome: 'APPROVED', summary: 'Correct and tested.', criteriaAssessment: [], findings: [], ...over,
});
async function finish(runId: string, output: Record<string, unknown>, schema: string, token?: string) {
  const res = await complete(h.t, runId, token ?? (await claim(h.t, runId)), output, schema);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await h.relay();
  await drainGithubSync(h.t);
}
const reached = async (taskId: string, status: string) =>
  (await q<{ n: number }>('SELECT count(*)::int AS n FROM task_transitions WHERE task_id = $1 AND to_status = $2', [taskId, status]))[0]!.n;
const failRun = async (runId: string) => {
  const token = await claim(h.t, runId);
  const res = await h.t.http.post(`/internal/v1/runs/${runId}/complete`).set(bearer(token)).send({
    schemaVersion: '1', status: 'failed', handoffs: [], escalations: [], usage: usage(1), error: { class: 'FATAL', code: 'LLM_DOWN', message: 'x' },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await h.relay();
  await drainGithubSync(h.t);
};

describe('security-sensitive pull requests get a Security Engineer run (IN-103, M5 AC 5)', () => {
  it('an auth middleware edit → a code review run and a security run with the diff, the reasons and the scanners', async () => {
    const f = await underReview(AUTH_DIFF);
    expect(f.review).toBeDefined();
    expect(f.security).toMatchObject({ status: 'QUEUED' });
    expect(f.security!.input).toMatchObject({
      taskId: f.task.id, pullRequest: { id: f.pr.id, headSha: H }, diff: expect.stringContaining('src/middleware/auth.ts'), diffTruncated: false,
      sensitiveReasons: ['auth'], workspace: { id: f.workspace.id }, requiredScanners: [...SCANNERS],
    });
    const [agent] = await q<{ agent_key: string }>('SELECT agent_key FROM agent_runs WHERE id = $1', [f.security!.id]);
    expect(agent!.agent_key).toBe('security-engineer');
    expect(await q('SELECT security_sha, security_reasons FROM pull_requests WHERE id = $1', [f.pr.id])).toEqual([{ security_sha: H, security_reasons: ['auth'] }]);
  });

  it('a new dependency → a security run; an ordinary change → none, and nothing is required', async () => {
    const dep = await underReview(DEP_DIFF);
    expect(dep.security!.input).toMatchObject({ sensitiveReasons: ['dependencies'] });
    const plain = await underReview(PLAIN_DIFF);
    expect(plain.security).toBeUndefined();
    expect(await q('SELECT security_sha FROM pull_requests WHERE id = $1', [plain.pr.id])).toEqual([{ security_sha: null }]);
  });

  it('a replayed review job creates one security run', async () => {
    const f = await underReview(AUTH_DIFF);
    await h.t.app.get(ReviewPolicy).startReview(f.task.id);
    await h.t.app.get(ReviewPolicy).startReview(f.task.id);
    expect(await runsOf(f.task.id, 'security')).toHaveLength(1);
    expect(await runsOf(f.task.id, 'review')).toHaveLength(1);
  });
});

describe('the security review gates REVIEW_APPROVED (IN-104, IN-105)', () => {
  it('M5 AC 5: a seeded HIGH from a signed semgrep run blocks T8, though the agent says PASS and the code review approves', async () => {
    const f = await underReview(AUTH_DIFF);
    await finish(f.review.id, codeReport(f.pr.id), REVIEW);
    expect((await taskRow(f.task.id)).status).toBe('IN_REVIEW'); // waiting for the security review
    const scans = await scanAll(f, [HIGH]);
    await finish(f.security!.id, secReport(f.pr.id, scans), SEC);
    expect(await reached(f.task.id, 'REVIEW_APPROVED')).toBe(0);
    expect(await reached(f.task.id, 'CHANGES_REQUESTED')).toBe(1);
    const [review] = await q<{ id: string; outcome: string; kind: string }>("SELECT id, outcome, kind FROM reviews WHERE run_id = $1", [f.security!.id]);
    expect(review).toMatchObject({ kind: 'security', outcome: 'BLOCK' });
    expect(await q('SELECT source, scanner, severity, cwe, file, line, status FROM security_findings WHERE review_id = $1', [review!.id])).toEqual([
      { source: 'scanner', scanner: 'semgrep', severity: 'HIGH', cwe: 'CWE-78', file: 'src/middleware/auth.ts', line: 8, status: 'open' },
    ]);
  });

  it('the code review approved first, then a clean security review → T8 once', async () => {
    const f = await underReview(AUTH_DIFF);
    await finish(f.review.id, codeReport(f.pr.id), REVIEW);
    await finish(f.security!.id, secReport(f.pr.id, await scanAll(f)), SEC);
    expect(await reached(f.task.id, 'REVIEW_APPROVED')).toBe(1);
    expect((await q<{ outcome: string }>('SELECT outcome FROM reviews WHERE run_id = $1', [f.security!.id]))[0]!.outcome).toBe('PASS');
  });

  it('the security review first (task still PR_OPEN), then the code review approves → T8 once', async () => {
    const f = await underReview(AUTH_DIFF);
    await finish(f.security!.id, secReport(f.pr.id, await scanAll(f)), SEC);
    expect(await reached(f.task.id, 'REVIEW_APPROVED')).toBe(0);
    await finish(f.review.id, codeReport(f.pr.id), REVIEW);
    expect(await reached(f.task.id, 'REVIEW_APPROVED')).toBe(1);
  });

  it("a MEDIUM is PASS_WITH_FINDINGS and does not block; the agent's manual HIGH does", async () => {
    const f = await underReview(AUTH_DIFF);
    await finish(f.review.id, codeReport(f.pr.id), REVIEW);
    const medium = { ...HIGH, ruleId: 'aether.js-weak-hash', severity: 'MEDIUM', cwe: 'CWE-328', line: 3 };
    await finish(f.security!.id, secReport(f.pr.id, await scanAll(f, [medium])), SEC);
    // IN-140: it does not block, but its finding goes back to the developer as a comment round (T9C), not a review cycle.
    expect(await reached(f.task.id, 'CHANGES_REQUESTED')).toBe(1);
    expect(await q('SELECT review_cycles, comment_rounds FROM tasks WHERE id = $1', [f.task.id])).toEqual([{ review_cycles: 0, comment_rounds: 1 }]);
    expect((await q<{ outcome: string }>('SELECT outcome FROM reviews WHERE run_id = $1', [f.security!.id]))[0]!.outcome).toBe('PASS_WITH_FINDINGS');

    const g = await underReview(AUTH_DIFF);
    await finish(g.review.id, codeReport(g.pr.id), REVIEW);
    const manual = { severity: 'HIGH', title: 'Missing authorisation check', file: 'src/middleware/auth.ts', line: 2, cwe: 'CWE-862', exploitScenario: 'any user', remediation: 'check the role', source: 'manual' };
    await finish(g.security!.id, secReport(g.pr.id, await scanAll(g), { verdict: 'PASS_WITH_FINDINGS', findings: [manual] }), SEC);
    expect(await reached(g.task.id, 'CHANGES_REQUESTED')).toBe(1);
  });

  it('the agent marking the scanner HIGH a false positive does not clear it: still BLOCK, the finding stays open with the triage', async () => {
    const f = await underReview(AUTH_DIFF);
    await finish(f.review.id, codeReport(f.pr.id), REVIEW);
    const triage = { severity: 'LOW', title: 'not reachable', file: 'src/middleware/auth.ts', line: 8, cwe: 'CWE-78', exploitScenario: 'none', remediation: 'none', source: 'scanner', falsePositive: { reason: 'cmd is a constant upstream' } };
    await finish(f.security!.id, secReport(f.pr.id, await scanAll(f, [HIGH]), { findings: [triage] }), SEC);
    expect(await reached(f.task.id, 'CHANGES_REQUESTED')).toBe(1);
    const rows = await q<{ severity: string; status: string; details: { triage?: { falsePositive?: unknown } } }>(
      'SELECT severity, status, details FROM security_findings sf JOIN reviews r ON r.id = sf.review_id WHERE r.run_id = $1', [f.security!.id]);
    expect(rows).toHaveLength(1); // the triage attached to the scanner finding, not a second finding
    expect(rows[0]).toMatchObject({ severity: 'HIGH', status: 'open', details: { triage: { falsePositive: { reason: 'cmd is a constant upstream' } } } });
  });
});

describe('security evidence must be this run’s signed, successful scans at the head (IN-104)', () => {
  const missing = async (prepare: (f: Awaited<ReturnType<typeof underReview>>) => Promise<{ id: string; scanner: string }[]>, code: string) => {
    const f = await underReview(AUTH_DIFF);
    await finish(f.review.id, codeReport(f.pr.id), REVIEW);
    const token = await claim(h.t, f.security!.id);
    await finish(f.security!.id, secReport(f.pr.id, await prepare(f)), SEC, token);
    expect((await runsOf(f.task.id, 'security'))[0]).toMatchObject({ status: 'FAILED', error: { code } });
    expect((await taskRow(f.task.id)).status).toBe('BLOCKED');
    expect(await reached(f.task.id, 'REVIEW_APPROVED')).toBe(0);
  };

  it('no osv-scanner run → SECURITY_EVIDENCE_MISSING, the task blocks', () =>
    missing((f) => Promise.all(['gitleaks', 'semgrep'].map((s) => scan(f, s, { runId: f.security!.id }))), 'SECURITY_EVIDENCE_MISSING'));

  it('an osv-scanner that was unavailable or failed → SECURITY_EVIDENCE_MISSING', () =>
    missing((f) => Promise.all(SCANNERS.map((s) => scan(f, s, { runId: f.security!.id, status: s === 'osv-scanner' ? 'unavailable' : 'ok' }))), 'SECURITY_EVIDENCE_MISSING'));

  it("another run's scans, or scans of another head → SECURITY_EVIDENCE_MISSING", async () => {
    await missing((f) => Promise.all(SCANNERS.map((s) => scan(f, s, { runId: f.review.id }))), 'SECURITY_EVIDENCE_MISSING');
    await missing((f) => Promise.all(SCANNERS.map((s) => scan(f, s, { runId: f.security!.id, headSha: H2 }))), 'SECURITY_EVIDENCE_MISSING');
  });

  it('a cited scanner run that is not one of its own → SECURITY_EVIDENCE_INVALID', () =>
    missing(async (f) => [...(await scanAll(f)), { id: randomUUID(), scanner: 'semgrep' }], 'SECURITY_EVIDENCE_INVALID'));
});

describe('security runs and the current head (IN-104)', () => {
  it('a failed security run on an older head does not block the task', async () => {
    const f = await underReview(AUTH_DIFF);
    await q('UPDATE pull_requests SET head_sha = $2 WHERE id = $1', [f.pr.id, H2]);
    await failRun(f.security!.id);
    expect((await taskRow(f.task.id)).status).not.toBe('BLOCKED');
  });

  it('a failed security run on the head blocks the task; restoring it (T22) starts a new security run', async () => {
    const f = await underReview(AUTH_DIFF);
    await finish(f.review.id, codeReport(f.pr.id), REVIEW);
    await failRun(f.security!.id);
    const blocked = await taskRow(f.task.id);
    expect(blocked.status).toBe('BLOCKED');
    await h.t.app.get(WorkflowService).transition({ taskId: f.task.id, to: 'IN_REVIEW', actor: h.po, expectedVersion: blocked.version });
    await h.relay();
    await drainGithubSync(h.t);
    const runs = await runsOf(f.task.id, 'security');
    expect(runs.map((r) => r.status)).toEqual(['FAILED', 'QUEUED']);
    expect(await runsOf(f.task.id, 'review')).toHaveLength(1); // the code review of this head is done
  });
});

/** The developer's next implementation run, completed with a report on `sha` (as reviews.test.ts). */
async function finishDev(taskId: string, workspaceId: string, sha: string) {
  const runs = await q<{ id: string; input: Record<string, unknown> }>(
    "SELECT id, input FROM agent_runs WHERE task_id = $1 AND purpose = 'implementation' AND status = 'QUEUED'", [taskId]);
  expect(runs).toHaveLength(1);
  h.setHead(workspaceId, sha);
  const token = await claim(h.t, runs[0]!.id);
  await h.testRun(workspaceId, 'unit', sha);
  const [ws] = await q<{ branch: string }>('SELECT branch FROM workspaces WHERE id = $1', [workspaceId]);
  const [criterion] = await q<{ id: string }>('SELECT id FROM acceptance_criteria WHERE task_id = $1', [taskId]);
  return complete(h.t, runs[0]!.id, token, {
    taskId, branch: ws!.branch, headSha: sha, objective: 'Fix the finding', summary: 'Uses execFile', filesChanged: [{ path: 'src/middleware/auth.ts', changeType: 'modified', purpose: 'fix' }],
    technicalDecisions: [], testsExecuted: [], acceptanceCriteria: [{ criterionId: criterion!.id, status: 'met', evidence: 'auth.spec.ts' }],
    addressedFindings: [], knownLimitations: [], newDependencies: [],
  }, 'outputs/ImplementationReport@1');
}
/** A security BLOCK on H (a seeded semgrep HIGH) after an approving code review. */
async function securityBlocked() {
  const f = await underReview(AUTH_DIFF);
  await finish(f.review.id, codeReport(f.pr.id), REVIEW);
  await finish(f.security!.id, secReport(f.pr.id, await scanAll(f, [HIGH])), SEC);
  await h.relay();
  return f;
}

describe('security findings go to the developer and onto the pull request (IN-106)', () => {
  it('after a security BLOCK the same developer gets a run with the open findings, CRITICAL/HIGH first', async () => {
    const f = await securityBlocked();
    expect((await taskRow(f.task.id)).status).toBe('IN_PROGRESS');
    const dev = await q<{ agent_key: string; input: Record<string, unknown> }>(
      "SELECT agent_key, input FROM agent_runs WHERE task_id = $1 AND purpose = 'implementation' ORDER BY queued_at", [f.task.id]);
    expect(dev).toHaveLength(2);
    expect(dev[1]!.agent_key).toBe(dev[0]!.agent_key);
    expect(dev[1]!.input).toMatchObject({
      securityFindings: [{ severity: 'HIGH', cwe: 'CWE-78', file: 'src/middleware/auth.ts', line: 8, title: HIGH.title, source: 'scanner' }],
    });
  });

  it('a developer cycle that ends on the blocked head fails NO_CHANGES_SINCE_REVIEW', async () => {
    const f = await securityBlocked();
    const res = await finishDev(f.task.id, f.workspace.id, H);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [run] = await q<{ status: string; error: { code?: string } }>(
      "SELECT status, error FROM agent_runs WHERE task_id = $1 AND purpose = 'implementation' ORDER BY queued_at DESC LIMIT 1", [f.task.id]);
    expect(run).toMatchObject({ status: 'FAILED', error: { code: 'NO_CHANGES_SINCE_REVIEW' } });
  });

  it('the security review is posted once, as a blocking review naming the CWE and the file, beside the code review', async () => {
    const f = await securityBlocked();
    await drainGithubSync(h.t);
    const posted = h.fake.reviews.filter((r) => String(r.body).includes('Aether security review'));
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ event: 'REQUEST_CHANGES', commit_id: H, comments: [{ path: 'src/middleware/auth.ts', line: 8 }] });
    expect(posted[0]!.body).toContain('CWE-78');
    expect(posted[0]!.body).toContain('src/middleware/auth.ts:8');
    expect((await q<{ github_review_id: number | null }>('SELECT github_review_id FROM reviews WHERE run_id = $1', [f.security!.id]))[0]!.github_review_id).not.toBeNull();
  });
});

describe('final review: no task is left waiting, and a security review stays required (I-1, I-2, I-3)', () => {
  it('I-1: a sensitive head with the security-engineer disabled blocks the task instead of waiting forever', async () => {
    await q("UPDATE agents SET enabled = false WHERE key = 'security-engineer'");
    try {
      const f = await underReview(AUTH_DIFF);
      expect(f.security).toBeUndefined();
      expect((await taskRow(f.task.id)).status).toBe('BLOCKED');
      const [t] = await q<{ reason: string }>(
        "SELECT reason FROM task_transitions WHERE task_id = $1 AND to_status = 'BLOCKED' ORDER BY occurred_at DESC LIMIT 1", [f.task.id]);
      expect(t!.reason).toContain('SECURITY_AGENT_UNAVAILABLE');
    } finally {
      await q("UPDATE agents SET enabled = true WHERE key = 'security-engineer'");
    }
  });

  it('I-2: restoring a task a REJECTED code review blocked gets a new code review of the head', async () => {
    const f = await underReview(PLAIN_DIFF);
    await finish(f.review.id, codeReport(f.pr.id, { outcome: 'REJECTED', summary: 'Wrong approach.' }), REVIEW);
    const blocked = await taskRow(f.task.id);
    expect(blocked.status).toBe('BLOCKED');
    await h.t.app.get(WorkflowService).transition({ taskId: f.task.id, to: 'IN_REVIEW', actor: h.po, expectedVersion: blocked.version });
    await h.relay();
    await drainGithubSync(h.t);
    expect((await runsOf(f.task.id, 'review')).map((r) => r.status)).toEqual(['SUCCEEDED', 'QUEUED']);
  });

  it('I-3: once a PR needed a security review, every later head does, though its diff alone would not', async () => {
    const f = await securityBlocked();
    h.fake.diffs[`${f.repo.full}#${f.pr.number}`] = PLAIN_DIFF;
    const res = await finishDev(f.task.id, f.workspace.id, H2);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await deliver(); // ensure pushes H2 → T6 → runs.review
    await deliver();
    const runs = await runsOf(f.task.id, 'security');
    expect(runs).toHaveLength(2);
    expect(runs[1]!.input).toMatchObject({ pullRequest: { headSha: H2 }, sensitiveReasons: ['previously-reviewed'] });
  });
});

/** A signed scan of `sha` by `runId`: semgrep reports `findings`, the others nothing. */
const scanHead = (f: Parameters<typeof scan>[0], runId: string, sha: string, findings: object[]) =>
  Promise.all(SCANNERS.map((s) => scan(f, s, { runId, headSha: sha, findings: s === 'semgrep' ? findings : [] })));

describe('the PO triages security findings (IN-109; doc 05 §5.9)', () => {
  let po: Awaited<ReturnType<typeof login>>;
  let secret = '';
  beforeAll(async () => {
    po = await login(h.t);
    secret = (await po.agent.post('/api/v1/auth/totp/enroll').set('x-csrf-token', po.csrf)).body.secret as string;
    expect((await po.agent.post('/api/v1/auth/totp/verify').set('x-csrf-token', po.csrf).send({ code: totp(secret) })).status).toBe(204);
  });
  const triage = (id: string, body: Record<string, unknown>) =>
    po.agent.patch(`/api/v1/security-findings/${id}`).set('x-csrf-token', po.csrf).send(body);
  const findingOf = async (runId: string) =>
    (await q<{ id: string; status: string; details: Record<string, unknown> }>(
      'SELECT f.id, f.status, f.details FROM security_findings f JOIN reviews r ON r.id = f.review_id WHERE r.run_id = $1', [runId]))[0]!;

  it('only the owner, with a note, and TOTP for a HIGH: an agent token 401, a maintainer 403, no note 400, no code 401', async () => {
    const f = await securityBlocked();
    const finding = await findingOf(f.security!.id);
    expect((await h.t.http.patch(`/api/v1/security-findings/${finding.id}`).set(bearer(h.t.config.serviceTokens.agentRuntime)).send({ status: 'false_positive', note: 'x' })).status).toBe(401);
    const email = `triage-maintainer-${randomUUID()}@aether.test`;
    await q('INSERT INTO users (id, email, display_name, role, password_hash) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), email, 'm', 'maintainer', await hashPassword('another long passphrase')]);
    const m = request.agent(h.t.app.getHttpServer());
    const csrf = (await m.post('/api/v1/auth/login').send({ email, password: 'another long passphrase' })).body.csrfToken as string;
    expect((await m.patch(`/api/v1/security-findings/${finding.id}`).set('x-csrf-token', csrf).send({ status: 'false_positive', note: 'x', totpCode: '123456' })).status).toBe(403);
    expect((await triage(finding.id, { status: 'false_positive', totpCode: totp(secret) })).status).toBe(400);
    expect((await triage(finding.id, { status: 'false_positive', note: 'Test fixture, never deployed.' })).body).toMatchObject({ code: 'MFA_REQUIRED' });
    expect((await findingOf(f.security!.id)).status).toBe('open');
  });

  it('the PO marks the HIGH a false positive: recorded and audited; the next head\'s scan of the same rule and file is stored false_positive and T8 follows', async () => {
    const f = await securityBlocked();
    const finding = await findingOf(f.security!.id);
    const res = await triage(finding.id, { status: 'false_positive', note: 'The command is a constant list.', totpCode: totp(secret) });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ id: finding.id, status: 'false_positive' });
    const after = await findingOf(f.security!.id);
    expect(after.details).toMatchObject({ ruleId: HIGH.ruleId, humanTriage: { triagedBy: po.user.id, note: 'The command is a constant list.', status: 'false_positive' } });
    expect(await q("SELECT 1 FROM audit.events WHERE action = 'security_finding.triaged' AND subject_id = $1", [finding.id])).toHaveLength(1);

    expect((await finishDev(f.task.id, f.workspace.id, H2)).status).toBe(200);
    await deliver();
    await deliver();
    const [, review2] = await runsOf(f.task.id, 'review');
    const [, sec2] = await runsOf(f.task.id, 'security');
    await finish(review2!.id, codeReport(f.pr.id, { headSha: H2 }), REVIEW);
    await finish(sec2!.id, secReport(f.pr.id, await scanHead(f, sec2!.id, H2, [{ ...HIGH, line: 12 }]), { headSha: H2 }), SEC);
    const carried = await findingOf(sec2!.id);
    expect(carried).toMatchObject({ status: 'false_positive', details: { humanTriage: { from: finding.id } } });
    expect(await reached(f.task.id, 'REVIEW_APPROVED')).toBe(1);
  });

  it('another rule in the same file, or the same rule in another repository, still blocks', async () => {
    const f = await securityBlocked();
    const finding = await findingOf(f.security!.id);
    expect((await triage(finding.id, { status: 'accepted_risk', note: 'Accepted until Q1.', totpCode: totp(secret) })).status).toBe(200);
    const other = await securityBlocked(); // another task, another repository, the same rule and file
    expect((await findingOf(other.security!.id)).status).toBe('open');
    expect((await finishDev(f.task.id, f.workspace.id, H2)).status).toBe(200);
    await deliver();
    await deliver();
    const [, review2] = await runsOf(f.task.id, 'review');
    const [, sec2] = await runsOf(f.task.id, 'security');
    await finish(review2!.id, codeReport(f.pr.id, { headSha: H2 }), REVIEW);
    await finish(sec2!.id, secReport(f.pr.id, await scanHead(f, sec2!.id, H2, [{ ...HIGH, ruleId: 'aether.js-eval' }]), { headSha: H2 }), SEC);
    expect((await findingOf(sec2!.id)).status).toBe('open');
    expect(await reached(f.task.id, 'REVIEW_APPROVED')).toBe(0);
    expect(await reached(f.task.id, 'CHANGES_REQUESTED')).toBe(2);
  });

  it('final review (I2): a new instance of the triaged rule in the same file keeps every instance open', async () => {
    const f = await securityBlocked();
    const finding = await findingOf(f.security!.id);
    expect((await triage(finding.id, { status: 'false_positive', note: 'Constant list.', totpCode: totp(secret) })).status).toBe(200);
    expect((await finishDev(f.task.id, f.workspace.id, H2)).status).toBe(200);
    await deliver();
    await deliver();
    const [, review2] = await runsOf(f.task.id, 'review');
    const [, sec2] = await runsOf(f.task.id, 'security');
    await finish(review2!.id, codeReport(f.pr.id, { headSha: H2 }), REVIEW);
    await finish(sec2!.id, secReport(f.pr.id, await scanHead(f, sec2!.id, H2, [HIGH, { ...HIGH, line: 40 }]), { headSha: H2 }), SEC);
    const rows = await q<{ status: string }>('SELECT f.status FROM security_findings f JOIN reviews r ON r.id = f.review_id WHERE r.run_id = $1', [sec2!.id]);
    expect(rows.map((r) => r.status)).toEqual(['open', 'open']);
    expect(await reached(f.task.id, 'REVIEW_APPROVED')).toBe(0);
  });
});
