import type { Finding } from '@aether/contracts';
import { DB, type Db } from '../../src/database/database.module.js';
import { type PrSnapshot, PullRequestSyncService } from '../../src/github/pull-request-sync.service.js';
import { insertReview } from '../../src/quality/reviews.repo.js';
import { ReviewPolicy } from '../../src/quality/review.policy.js';
import { PullRequestsService } from '../../src/github/pull-requests.service.js';
import { vi } from 'vitest';
import { drainGithubSync, waitingGithubSyncJobIds } from '../support/drain-queue.js';
import { claim, complete } from './runtime-sim.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { approvedArchitectureDecisions } from '../../src/tasks/po-notes.js';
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
    await review(pr.id, runId, { findings: [finding({ severity: 'MEDIUM' })] });
    // IN-140: an open MEDIUM comment goes back to the developer first (T9C) while comment rounds are left.
    await expect(approve(task.id)).rejects.toMatchObject({ detail: expect.stringContaining('open review comments to resolve') });
    await q('UPDATE tasks SET comment_rounds = 2 WHERE id = $1', [task.id]);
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

const REPORT = 'outputs/ReviewReport@1';
interface ReviewRun { id: string; status: string; input: Record<string, unknown>; error: { code?: string } | null }
const reviewRuns = (taskId: string) =>
  q<ReviewRun>("SELECT id, status, input, error FROM agent_runs WHERE task_id = $1 AND purpose = 'review' ORDER BY queued_at", [taskId]);

/** A task whose PR is open and whose review run has been created (T6's runs.review effect, then the review job). */
async function underReview() {
  const done = await completedTask();
  const [ws] = await q<{ branch: string }>('SELECT branch FROM workspaces WHERE id = $1', [done.workspace.id]);
  await deliver(); // ensure → T6
  const [pr] = await q<{ id: string; number: number }>('SELECT id, number FROM pull_requests WHERE task_id = $1', [done.task.id]);
  h.fake.diffs[`${done.repo.full}#${pr!.number}`] = `diff --git a/src/export.ts b/src/export.ts\n+export const csv = () => 'a,b';\n`;
  void ws;
  await deliver(); // runs.review → review job → run
  const [run] = await reviewRuns(done.task.id);
  return { ...done, pr: pr!, run: run! };
}
const reportFor = (prId: string, over: Record<string, unknown> = {}) => ({
  pullRequestId: prId, headSha: H, outcome: 'APPROVED', summary: 'Correct and tested.', criteriaAssessment: [], findings: [], ...over,
});
async function finishReview(runId: string, output: Record<string, unknown>) {
  const res = await complete(h.t, runId, await claim(h.t, runId), output, REPORT);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await h.relay(); // the review's jobs leave through the outbox, after the completion commits (final review C1)
  await drainGithubSync(h.t);
}

describe('review runs (IN-88, IN-89)', () => {
  it("the review's input carries the pull request's description as the platform wrote it (IN-155)", async () => {
    const { pr, run } = await underReview();
    const written = h.fake.pulls.find((p) => p.number === pr.number)!.body;
    expect(run.input).toMatchObject({ pullRequest: { id: pr.id, body: written } });
  });

  it('PR_OPEN → a review run for code-reviewer with the diff, criteria and the developer report labelled unverifiedClaim; no token in its input', async () => {
    const { task, pr, run, workspace } = await underReview();
    expect(run).toBeDefined();
    const [row] = await q<{ agent_key: string }>('SELECT agent_key FROM agent_runs WHERE id = $1', [run.id]);
    expect(row!.agent_key).toBe('code-reviewer');
    expect(run.input).toMatchObject({
      taskId: task.id, pullRequest: { id: pr.id, number: pr.number, headSha: H }, diff: expect.stringContaining('export const csv'), diffTruncated: false,
      developerReport: { unverifiedClaim: true, report: { taskId: task.id } }, criteria: [{ ref: 'AC1', text: 'has a header row' }],
      context: { pr: { number: pr.number, head_sha: H } },
      workspace: { id: workspace.id, branch: expect.any(String), baseRef: 'main' },
    });
    expect(JSON.stringify(run.input)).not.toMatch(/ghs_/);
    // IN-137: the executor-signed test runs on the PR head are evidence the reviewer can rely on.
    expect(run.input).toMatchObject({
      evidence: { testRuns: [{ suite: 'unit', headSha: H, exitCode: 0, timedOut: false, dirty: false, freshInstall: true, scriptsChanged: false }] },
      productOwnerNotes: [],
    });
    // IN-144: what a fresh install ran (npm ci, say), so a reviewer can see that a freshInstall run proves it.
    const [repo] = await q<{ execution_profile: { install: unknown } }>('SELECT execution_profile FROM repositories WHERE id = (SELECT repository_id FROM tasks WHERE id = $1)', [task.id]);
    expect((run.input.evidence as Record<string, unknown>).install).toEqual(repo!.execution_profile.install);
  });

  it('claiming the review run moves the task to IN_REVIEW (T7)', async () => {
    const { task, run } = await underReview();
    await claim(h.t, run.id);
    expect((await taskRow(task.id)).status).toBe('IN_REVIEW');
  });

  it('APPROVED → REVIEW_APPROVED (T8), one reviews row with the run, head and outcome', async () => {
    const { task, pr, run } = await underReview();
    await finishReview(run.id, reportFor(pr.id));
    expect((await taskRow(task.id)).status).toBe('REVIEW_APPROVED');
    expect(await q('SELECT run_id, head_sha, outcome, kind, stale FROM reviews WHERE pull_request_id = $1', [pr.id])).toEqual([
      { run_id: run.id, head_sha: H, outcome: 'APPROVED', kind: 'code', stale: false },
    ]);
  });

  it('CHANGES_REQUESTED → T9 and review_cycles 1', async () => {
    const { task, pr, run } = await underReview();
    await finishReview(run.id, reportFor(pr.id, { outcome: 'CHANGES_REQUESTED', findings: [{ severity: 'HIGH', category: 'correctness', title: 'no header', rationale: 'AC1', suggestion: 'add one', blocking: true }] }));
    const [t9] = await q("SELECT 1 FROM audit.events WHERE action = 'task.transitioned' AND subject_id = $1 AND data->>'transition' = 'T9'", [task.id]);
    expect(t9).toBeDefined();
    expect((await q<{ review_cycles: number }>('SELECT review_cycles FROM tasks WHERE id = $1', [task.id]))[0]!.review_cycles).toBe(1);
  });

  it("REJECTED → BLOCKED 'REVIEW_REJECTED: <summary>'", async () => {
    const { task, pr, run } = await underReview();
    await finishReview(run.id, reportFor(pr.id, { outcome: 'REJECTED', summary: 'Solves the wrong problem.' }));
    expect(await taskRow(task.id)).toMatchObject({ status: 'BLOCKED', blocked_reason: 'REVIEW_REJECTED: Solves the wrong problem.' });
  });

  it('APPROVED with a CRITICAL finding → the run fails REVIEW_INCONSISTENT and the task is BLOCKED', async () => {
    const { task, pr, run } = await underReview();
    await finishReview(run.id, reportFor(pr.id, { findings: [{ severity: 'CRITICAL', category: 'security', title: 'SQL injection', rationale: 'r', suggestion: 's', blocking: false }] }));
    expect((await reviewRuns(task.id))[0]).toMatchObject({ status: 'FAILED', error: { code: 'REVIEW_INCONSISTENT' } });
    expect((await taskRow(task.id)).status).toBe('BLOCKED');
    expect(await q('SELECT 1 FROM reviews WHERE pull_request_id = $1', [pr.id])).toHaveLength(0);
  });

  it("a review whose headSha is not the run's head → REVIEW_HEAD_MISMATCH", async () => {
    const { task, pr, run } = await underReview();
    await finishReview(run.id, reportFor(pr.id, { headSha: H2 }));
    expect((await reviewRuns(task.id))[0]).toMatchObject({ status: 'FAILED', error: { code: 'REVIEW_HEAD_MISMATCH' } });
  });

  it('the PR head moved during the review → the review is stale, no transition, and a new review run on the new head', async () => {
    const { task, pr, run } = await underReview();
    const token = await claim(h.t, run.id);
    await q('UPDATE pull_requests SET head_sha = $2 WHERE id = $1', [pr.id, H2]);
    const res = await complete(h.t, run.id, token, reportFor(pr.id), REPORT);
    expect(res.status).toBe(200);
    expect(await q('SELECT stale FROM reviews WHERE pull_request_id = $1', [pr.id])).toEqual([{ stale: true }]);
    expect((await taskRow(task.id)).status).toBe('IN_REVIEW');
    expect(await waitingGithubSyncJobIds(h.t)).not.toContain(`review-${task.id}`); // not before the commit (C1)
    await h.relay();
    expect(await waitingGithubSyncJobIds(h.t)).toContain(`review-${task.id}`);
    await drainGithubSync(h.t);
    const runs = await reviewRuns(task.id);
    expect(runs).toHaveLength(2);
    expect(runs[1]!.input).toMatchObject({ pullRequest: { headSha: H2 } });
  });

  it('two review jobs for the same head → one run', async () => {
    const { task } = await underReview();
    await h.t.app.get(ReviewPolicy).startReview(task.id);
    await h.t.app.get(ReviewPolicy).startReview(task.id);
    expect(await reviewRuns(task.id)).toHaveLength(1);
  });
});

/** The developer's next implementation run: claimed, a green suite on `sha`, completed with a report on `sha`. */
async function finishDev(taskId: string, workspaceId: string, sha: string) {
  const runs = await q<{ id: string; input: Record<string, unknown> }>(
    "SELECT id, input FROM agent_runs WHERE task_id = $1 AND purpose = 'implementation' AND status = 'QUEUED'", [taskId]);
  expect(runs).toHaveLength(1);
  h.setHead(workspaceId, sha);
  const token = await claim(h.t, runs[0]!.id);
  await h.testRun(workspaceId, 'unit', sha);
  const [ws] = await q<{ branch: string }>('SELECT branch FROM workspaces WHERE id = $1', [workspaceId]);
  const [criterion] = await q<{ id: string }>('SELECT id FROM acceptance_criteria WHERE task_id = $1', [taskId]);
  const res = await complete(h.t, runs[0]!.id, token, {
    taskId, branch: ws!.branch, headSha: sha, objective: 'Fix the review', summary: 'Adds the header row', filesChanged: [{ path: 'src/export.ts', changeType: 'modified', purpose: 'header' }],
    technicalDecisions: [], testsExecuted: [], acceptanceCriteria: [{ criterionId: criterion!.id, status: 'met', evidence: 'export.spec.ts' }],
    addressedFindings: [], knownLimitations: [], newDependencies: [],
  }, 'outputs/ImplementationReport@1');
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return runs[0]!;
}
const HIGH: Finding = { severity: 'HIGH', category: 'correctness', file: 'src/export.ts', line: 1, title: 'no header row', rationale: 'AC1 is not met', suggestion: 'emit a header', blocking: true };
const sha = (n: number) => String(n).repeat(40).slice(0, 40);

describe('change cycles (IN-90)', () => {
  it('CHANGES_REQUESTED returns to the same developer: T11 to IN_PROGRESS and a new implementation run with the findings and head', async () => {
    const { task, pr, run } = await underReview();
    await finishReview(run.id, reportFor(pr.id, { outcome: 'CHANGES_REQUESTED', summary: 'AC1 is not met.', findings: [HIGH] }));
    await h.relay();
    expect((await taskRow(task.id)).status).toBe('IN_PROGRESS');
    const dev = await q<{ agent_key: string; input: Record<string, unknown> }>(
      "SELECT agent_key, input FROM agent_runs WHERE task_id = $1 AND purpose = 'implementation' ORDER BY queued_at", [task.id]);
    expect(dev).toHaveLength(2);
    expect(dev[1]!.agent_key).toBe(dev[0]!.agent_key);
    expect(dev[1]!.input).toMatchObject({
      review: { headSha: H, summary: 'AC1 is not met.', findings: [{ severity: 'HIGH', file: 'src/export.ts', line: 1, title: 'no header row', blocking: true }] },
    });
    expect(dev[1]!.input).not.toHaveProperty('deliveryMode');
  });

  it("the Product Owner's notes on the task reach the developer and the re-review (IN-137)", async () => {
    const { task, pr, run, workspace } = await underReview();
    const [po] = await q<{ id: string }>("SELECT id FROM users ORDER BY created_at LIMIT 1");
    await q(
      `INSERT INTO task_transitions (id, task_id, from_status, to_status, actor, reason, task_version, occurred_at)
       VALUES (gen_random_uuid(), $1, 'BLOCKED', 'IN_PROGRESS', $2, 'Keep the placeholder workspace; remove it in T2.', 1, now()),
              (gen_random_uuid(), $1, 'PLANNING', 'READY', '{"type":"system","component":"planning"}', 'not a PO note', 1, now())`,
      [task.id, JSON.stringify({ type: 'human', userId: po!.id })],
    );
    const note = { note: 'Keep the placeholder workspace; remove it in T2.', fromStatus: 'BLOCKED', toStatus: 'IN_PROGRESS' };
    await finishReview(run.id, reportFor(pr.id, { outcome: 'CHANGES_REQUESTED', findings: [HIGH] }));
    await h.relay();
    const [dev] = await q<{ input: Record<string, unknown> }>(
      "SELECT input FROM agent_runs WHERE task_id = $1 AND purpose = 'implementation' ORDER BY queued_at DESC LIMIT 1", [task.id]);
    expect(dev!.input.productOwnerNotes).toEqual([expect.objectContaining(note)]);
    await finishDev(task.id, workspace.id, H2);
    await deliver(); // ensure pushes H2 → T6 → runs.review → the review job
    await deliver();
    const runs = await reviewRuns(task.id);
    expect(runs).toHaveLength(2);
    const rerun = runs[1]!;
    expect(rerun.input.productOwnerNotes).toEqual([expect.objectContaining(note)]);
  });

  it('a task left at PR_OPEN on a reviewed head before this release is settled by the catch-up at start (IN-144)', async () => {
    const { task, pr, run } = await underReview();
    await finishReview(run.id, reportFor(pr.id, { outcome: 'APPROVED' }));
    await h.relay();
    // Stuck as LW-57 was: back at PR_OPEN on the reviewed head, with no review job queued.
    await q("UPDATE tasks SET status = 'PR_OPEN', version = version + 1 WHERE id = $1", [task.id]);
    await h.t.app.get(ReviewPolicy).catchUp();
    await deliver();
    await h.relay();
    expect((await taskRow(task.id)).status).toMatch(/^(REVIEW_APPROVED|QA_IN_PROGRESS)$/);
  });

  it("the project's approved architecture decisions reach the developer, and only approved ones (IN-144)", async () => {
    const { task, pr, run } = await underReview();
    const [po] = await q<{ id: string }>("SELECT id FROM users ORDER BY created_at LIMIT 1");
    for (const [summary, status] of [['ADR: ADR-001 (revised): npm workspaces', 'approved'], ['ADR: ADR-099: still open', 'pending']] as const) {
      await q(
        `INSERT INTO approvals (id, project_id, kind, subject_type, subject_id, summary, details, status, requested_by, decided_by, decided_at)
         SELECT gen_random_uuid(), project_id, 'architecture', 'task', id, $2, '{}', $3::text, '{"type":"agent","agentKey":"architect"}',
                CASE WHEN $3::text = 'approved' THEN $4::uuid END, CASE WHEN $3::text = 'approved' THEN now() END
         FROM tasks WHERE id = $1`,
        [task.id, summary, status, po!.id],
      );
    }
    await finishReview(run.id, reportFor(pr.id, { outcome: 'CHANGES_REQUESTED', findings: [HIGH] }));
    await h.relay();
    const [dev] = await q<{ input: Record<string, unknown> }>(
      "SELECT input FROM agent_runs WHERE task_id = $1 AND purpose = 'implementation' ORDER BY queued_at DESC LIMIT 1", [task.id]);
    expect(dev!.input.approvedArchitectureDecisions).toEqual([expect.objectContaining({ summary: 'ADR: ADR-001 (revised): npm workspaces', approvedAt: expect.any(String) })]);
  });

  it("the review's input carries the project's approved architecture decisions (IN-161)", async () => {
    const { run } = await underReview();
    expect(run.input).toHaveProperty('approvedArchitectureDecisions');
  });

  it('IN-161: each approved ADR carries its decision, and an ADR that an approved revision replaced is left out', async () => {
    const { task } = await underReview();
    const [po] = await q<{ id: string }>('SELECT id FROM users ORDER BY created_at LIMIT 1');
    const [gen] = await q<{ id: string }>('SELECT gen_random_uuid() AS id');
    const original = gen!.id;
    const adr = (title: string, decision: string) => ({ title, context: 'c', decision, consequences: 'q', alternatives: [] });
    const rows: [string, string, Record<string, unknown>][] = [
      [original, 'ADR: ADR-002: Fastify', { adr: adr('ADR-002: Fastify', 'Use Fastify 5.') }],
      ['', 'ADR: ADR-002 (revised): Express 5', { revision: { adr: adr('ADR-002 (revised): Express 5', 'Use Express 5 with TypeScript.'), supersedesDocumentId: original } }],
      ['', 'ADR: ADR-003: tenants', { adr: adr('ADR-003: tenants', 'x'.repeat(10_000)) }],
    ];
    for (const [subject, summary, details] of rows) {
      await q(
        `INSERT INTO approvals (id, project_id, kind, subject_type, subject_id, summary, details, status, requested_by, decided_by, decided_at)
         SELECT gen_random_uuid(), project_id, 'architecture', 'memory_document', COALESCE(NULLIF($2, '')::uuid, gen_random_uuid()), $3, $4::jsonb, 'approved',
                '{"type":"agent","agentKey":"architect"}', $5::uuid, now()
         FROM tasks WHERE id = $1`,
        [task.id, subject, summary, JSON.stringify(details), po!.id],
      );
    }
    const decisions = await approvedArchitectureDecisions(h.t.app.get<Db>(DB), task.projectId);
    expect(decisions.map((d) => d.summary).sort()).toEqual(['ADR: ADR-002 (revised): Express 5', 'ADR: ADR-003: tenants']);
    expect(decisions.find((d) => d.summary.includes('revised'))).toMatchObject({ decision: 'Use Express 5 with TypeScript.' });
    expect(decisions.find((d) => d.summary.includes('ADR-003'))!.decision!.length).toBeLessThanOrEqual(4000);
  });

  it('after the developer completes again, the re-review targets the new SHA', async () => {
    const { task, pr, run, workspace } = await underReview();
    await finishReview(run.id, reportFor(pr.id, { outcome: 'CHANGES_REQUESTED', findings: [HIGH] }));
    await h.relay();
    await finishDev(task.id, workspace.id, H2);
    await deliver(); // ensure pushes H2 → T6 → runs.review → the review job
    await deliver();
    const runs = await reviewRuns(task.id);
    expect(runs).toHaveLength(2);
    expect(runs[1]!.input).toMatchObject({ pullRequest: { headSha: H2 } });
  });

  it('the third change request escalates to BLOCKED ESCALATED instead of a fourth cycle (doc 12 T11: review_cycles < 3)', async () => {
    const { task, pr, run, workspace } = await underReview();
    let review = run;
    for (let cycle = 1; cycle <= 3; cycle++) {
      const head = cycle === 1 ? H : sha(cycle);
      await finishReview(review.id, reportFor(pr.id, { headSha: head, outcome: 'CHANGES_REQUESTED', findings: [HIGH] }));
      await h.relay();
      if (cycle === 3) break;
      await finishDev(task.id, workspace.id, sha(cycle + 1));
      await deliver();
      await deliver();
      review = (await reviewRuns(task.id))[cycle]!;
      expect(review.input).toMatchObject({ pullRequest: { headSha: sha(cycle + 1) } });
    }
    expect(await taskRow(task.id)).toMatchObject({ status: 'BLOCKED', blocked_reason: 'ESCALATED' });
    expect(await q("SELECT 1 FROM agent_runs WHERE task_id = $1 AND purpose = 'implementation'", [task.id])).toHaveLength(3);
    // IN-150: the escalation asks the PO, who resumes it by approving with TOTP.
    expect(await q("SELECT 1 FROM approvals WHERE subject_id = $1 AND kind = 'resume_escalated' AND status = 'pending'", [task.id])).toHaveLength(1);
  });

  it('the PO lifting the escalation sends the changes back to the developer with fresh review cycles (IN-144)', async () => {
    const { task, pr, run, workspace } = await underReview();
    let review = run;
    for (let cycle = 1; cycle <= 3; cycle++) {
      const head = cycle === 1 ? H : sha(cycle);
      await finishReview(review.id, reportFor(pr.id, { headSha: head, outcome: 'CHANGES_REQUESTED', findings: [HIGH] }));
      await h.relay();
      if (cycle === 3) break;
      await finishDev(task.id, workspace.id, sha(cycle + 1));
      await deliver();
      await deliver();
      review = (await reviewRuns(task.id))[cycle]!;
    }
    const escalated = await taskRow(task.id);
    expect(escalated).toMatchObject({ status: 'BLOCKED', blocked_reason: 'ESCALATED' });
    const [approval] = await q<{ id: string }>(
      `INSERT INTO approvals (id, project_id, kind, subject_type, subject_id, summary, details, status, requested_by, decided_by, decided_at, mfa_verified)
       SELECT gen_random_uuid(), project_id, 'resume_escalated', 'task', id, 'resume', '{}', 'approved', '{"type":"system","component":"test"}', $2, now(), true FROM tasks WHERE id = $1 RETURNING id`,
      [task.id, (h.po as { userId: string }).userId],
    );
    await h.t.app.get(WorkflowService).transition({ taskId: task.id, to: 'CHANGES_REQUESTED', actor: h.po, expectedVersion: escalated.version, approvalId: approval!.id, reason: 'accept AC-2; add a root build script' });
    await h.relay();
    const after = await q<{ status: string; review_cycles: number }>('SELECT status, review_cycles FROM tasks WHERE id = $1', [task.id]);
    expect(after[0]).toMatchObject({ status: 'IN_PROGRESS', review_cycles: 0 });
    expect(await q("SELECT 1 FROM agent_runs WHERE task_id = $1 AND purpose = 'implementation' AND status = 'QUEUED'", [task.id])).toHaveLength(1);
  });
});

describe('posting reviews (IN-91)', () => {
  it('a CHANGES_REQUESTED review is posted as REQUEST_CHANGES with its inline comments; github_review_id is stored', async () => {
    const { pr, run } = await underReview();
    await finishReview(run.id, reportFor(pr.id, { outcome: 'CHANGES_REQUESTED', findings: [HIGH] }));
    expect(h.fake.reviews).toHaveLength(1);
    expect(h.fake.reviews[0]).toMatchObject({ event: 'REQUEST_CHANGES', commit_id: H, comments: [{ path: 'src/export.ts', line: 1 }] });
    expect(h.fake.reviews[0]!.body).toContain('**Aether code review: CHANGES_REQUESTED**');
    expect((await q<{ github_review_id: string }>('SELECT github_review_id FROM reviews WHERE run_id = $1', [run.id]))[0]!.github_review_id).toBe('5001');
  });

  it('LOW and NIT comments go on to QA without a comment round (IN-142)', async () => {
    const { task, pr, runId } = await openTask();
    await setStatus(task.id, 'IN_REVIEW');
    await review(pr.id, runId, { outcome: 'APPROVED_WITH_COMMENTS', findings: [finding(), finding({ severity: 'NIT', title: 'typo' })] });
    await approve(task.id);
    expect((await taskRow(task.id)).status).toBe('REVIEW_APPROVED');
  });

  it('comments on an approving review go back to the developer twice, then on to QA, never escalating (IN-140)', async () => {
    const { task, pr, run, workspace } = await underReview();
    const LOW: Finding = { ...HIGH, severity: 'MEDIUM', blocking: false, title: 'name the magic number' };
    const status = async () => (await q<{ status: string; review_cycles: number; comment_rounds: number }>('SELECT status, review_cycles, comment_rounds FROM tasks WHERE id = $1', [task.id]))[0]!;
    await finishReview(run.id, reportFor(pr.id, { outcome: 'APPROVED_WITH_COMMENTS', findings: [LOW] }));
    await h.relay();
    expect(await status()).toMatchObject({ status: 'IN_PROGRESS', review_cycles: 0, comment_rounds: 1 });
    const [dev] = await q<{ input: Record<string, unknown> }>(
      "SELECT input FROM agent_runs WHERE task_id = $1 AND purpose = 'implementation' ORDER BY queued_at DESC LIMIT 1", [task.id]);
    expect(dev!.input).toMatchObject({ review: { outcome: 'APPROVED_WITH_COMMENTS', findings: [expect.objectContaining({ title: 'name the magic number', blocking: false })] } });

    const heads = [H2, 'e'.repeat(40)];
    for (const [i, head] of heads.entries()) {
      await finishDev(task.id, workspace.id, head);
      await deliver();
      await deliver();
      const rerun = (await reviewRuns(task.id)).at(-1)!;
      await finishReview(rerun.id, reportFor(pr.id, { outcome: 'APPROVED_WITH_COMMENTS', headSha: head, findings: [LOW] }));
      await h.relay();
      if (i === 0) expect(await status()).toMatchObject({ status: 'IN_PROGRESS', comment_rounds: 2 });
    }
    // The third review's comments go on to QA with the PO's merge approval: no third round, no escalation.
    expect((await status()).status).toMatch(/^(REVIEW_APPROVED|QA_IN_PROGRESS)$/);
    expect(await status()).toMatchObject({ review_cycles: 0, comment_rounds: 2 });
  });

  it('a developer who answers comments without a new commit does not leave the task at PR_OPEN: the review of the head settles it (IN-144)', async () => {
    const { task, pr, run, workspace } = await underReview();
    const MEDIUM: Finding = { ...HIGH, severity: 'MEDIUM', blocking: false, title: 'set rootDir' };
    const status = async () => (await q<{ status: string; comment_rounds: number }>('SELECT status, comment_rounds FROM tasks WHERE id = $1', [task.id]))[0]!;
    await finishReview(run.id, reportFor(pr.id, { outcome: 'APPROVED_WITH_COMMENTS', findings: [MEDIUM] }));
    await h.relay();
    expect(await status()).toMatchObject({ status: 'IN_PROGRESS', comment_rounds: 1 });
    const reviewsBefore = (await reviewRuns(task.id)).length;
    const devRuns = async () => (await q("SELECT 1 FROM agent_runs WHERE task_id = $1 AND purpose = 'implementation'", [task.id])).length;
    const devBefore = await devRuns();
    await finishDev(task.id, workspace.id, H); // declines the comments: the head is unchanged
    await deliver();
    await deliver();
    await h.relay();
    // IN-153 (LW-58, 2026-12-29): one unchanged head is the developer's answer; no second round asks again.
    expect(await status()).toMatchObject({ status: expect.stringMatching(/^(REVIEW_APPROVED|QA_IN_PROGRESS)$/), comment_rounds: 2 });
    expect(await devRuns()).toBe(devBefore);
    expect((await reviewRuns(task.id)).length).toBe(reviewsBefore); // the review of the head stands: no new run
  });

  it('an APPROVED_WITH_COMMENTS review is posted as COMMENT, never APPROVE', async () => {
    const { pr, run } = await underReview();
    await finishReview(run.id, reportFor(pr.id, { outcome: 'APPROVED_WITH_COMMENTS', findings: [{ ...HIGH, severity: 'LOW', blocking: false }] }));
    expect(h.fake.reviews.map((r) => r.event)).toEqual(['COMMENT']);
    expect(h.fake.approveAttempts).toBe(0);
  });

  it('a 422 on an inline line is retried once without inline comments, the findings still in the body', async () => {
    const { pr, run } = await underReview();
    h.fake.commentLineLimit = 0;
    try {
      await finishReview(run.id, reportFor(pr.id, { outcome: 'CHANGES_REQUESTED', findings: [HIGH] }));
    } finally {
      h.fake.commentLineLimit = Number.POSITIVE_INFINITY;
    }
    expect(h.fake.reviews).toHaveLength(1);
    expect(h.fake.reviews[0]).toMatchObject({ event: 'REQUEST_CHANGES', comments: [] });
    expect(h.fake.reviews[0]!.body).toContain('no header row');
  });

  it('a stale review is not posted', async () => {
    const { pr, run } = await underReview();
    const token = await claim(h.t, run.id);
    await q('UPDATE pull_requests SET head_sha = $2 WHERE id = $1', [pr.id, H2]);
    await complete(h.t, run.id, token, reportFor(pr.id, { outcome: 'CHANGES_REQUESTED', findings: [HIGH] }), REPORT);
    await drainGithubSync(h.t);
    expect(h.fake.reviews).toHaveLength(0);
  });
});

describe('final review fixes', () => {
  it('C1: the review-post job is queued only once the completion has committed', async () => {
    const { pr, run } = await underReview();
    const res = await complete(h.t, run.id, await claim(h.t, run.id), reportFor(pr.id, { outcome: 'CHANGES_REQUESTED', findings: [HIGH] }), REPORT);
    expect(res.status).toBe(200);
    expect((await waitingGithubSyncJobIds(h.t)).filter((id) => id.startsWith('review-post-'))).toHaveLength(0);
    await h.relay();
    expect((await waitingGithubSyncJobIds(h.t)).filter((id) => id.startsWith('review-post-'))).toHaveLength(1);
  });

  it('I1: a review job that finds the head moved during the diff fetch fails so the queue retries it, then reviews the new head', async () => {
    const { task, pr } = await openTask();
    await deliver(); // runs.review effect → job; leave it, start by hand below
    await q("DELETE FROM agent_runs WHERE task_id = $1 AND purpose = 'review'", [task.id]);
    const prs = h.t.app.get(PullRequestsService);
    vi.spyOn(prs, 'diff').mockImplementationOnce(async () => {
      await q('UPDATE pull_requests SET head_sha = $2 WHERE id = $1', [pr.id, H2]);
      return { diff: '', truncated: false };
    });
    const policy = h.t.app.get(ReviewPolicy);
    await expect(policy.startReview(task.id)).rejects.toThrow(/moved/);
    const run = await policy.startReview(task.id);
    expect(run?.input).toMatchObject({ pullRequest: { headSha: H2 } });
  });

  it('I2: a refused transition rolls the review back: the run fails, nothing is recorded or posted, the task blocks', async () => {
    const { task, pr, run } = await underReview();
    await q("INSERT INTO pr_check_suites (id, pull_request_id, head_sha, github_suite_id, app_slug, status, conclusion) VALUES (gen_random_uuid(), $1, $2, 1, 'github-actions', 'completed', 'failure')", [pr.id, H]);
    await finishReview(run.id, reportFor(pr.id));
    expect((await reviewRuns(task.id))[0]).toMatchObject({ status: 'FAILED', error: { code: 'REVIEW_REFUSED' } });
    expect(await q('SELECT 1 FROM reviews WHERE pull_request_id = $1', [pr.id])).toHaveLength(0);
    expect(h.fake.reviews).toHaveLength(0);
    expect((await taskRow(task.id)).status).toBe('BLOCKED');
  });

  it('I3: a developer cycle that ends on the head the review asked to change fails and blocks the task', async () => {
    const { task, pr, run, workspace } = await underReview();
    await finishReview(run.id, reportFor(pr.id, { outcome: 'CHANGES_REQUESTED', findings: [HIGH] }));
    await h.relay();
    const dev = await finishDev(task.id, workspace.id, H);
    const [row] = await q<{ status: string; error: { code?: string } }>('SELECT status, error FROM agent_runs WHERE id = $1', [dev.id]);
    expect(row).toMatchObject({ status: 'FAILED', error: { code: 'NO_CHANGES_SINCE_REVIEW' } });
    expect((await taskRow(task.id)).status).toBe('BLOCKED');
  });
});
