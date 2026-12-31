import { totp } from '../../src/auth/totp.js';
import { PullRequestMergeService } from '../../src/github/pull-request-merge.service.js';
import { EscalationApprovalPolicy } from '../../src/quality/escalation-approval.policy.js';
import { type PrSnapshot, PullRequestSyncService } from '../../src/github/pull-request-sync.service.js';
import { WorkflowHooks } from '../../src/workflow/policy-hooks.js';
import { WorkflowService } from '../../src/workflow/workflow.service.js';
import { bearer, login } from './harness.js';
import { claim } from './runtime-sim.js';
import { H, usePrHarness } from './pr-harness.js';
import * as sim from './quality-sim.js';

/** M5d (IN-107..IN-110, M5 AC 6, AC 7): SHA-bound merge approvals, decided by the PO with TOTP. */
const h = usePrHarness();
const { q, taskRow } = h;
const runsOf = (taskId: string, purpose: string) => sim.runsOf(h, taskId, purpose);
const mergeApprovals = (taskId: string) => sim.mergeApprovals(h, taskId);
const ok = (runId: string, output: Record<string, unknown>, schema: string, token?: string) => sim.ok(h, runId, output, schema, token);
const qaPassed = () => sim.qaPassed(h);
const awaitingApproval = () => sim.awaitingApproval(h);

describe('the merge approval request (IN-107; doc 12 T13, T16)', () => {
  it('QA passing asks the PO for one merge approval bound to the head, with the evidence, and the task awaits it', async () => {
    const f = await awaitingApproval();
    expect(await mergeApprovals(f.task.id)).toHaveLength(1);
    expect(f.approval).toMatchObject({ status: 'pending', bound_sha: H, decided_by: null });
    expect(f.approval.details).toMatchObject({
      pullRequest: { id: f.pr.id, number: f.pr.number, headSha: H, url: expect.stringContaining(`/pull/${f.pr.number}`) },
      review: { outcome: 'APPROVED' }, qa: { verdict: 'PASSED' }, security: null, riskFlags: [], costUsd: expect.any(Number),
    });
    expect((await taskRow(f.task.id)).status).toBe('AWAITING_HUMAN_APPROVAL');
    const [t16] = await q<{ evidence: { type: string; id: string }[] }>(
      "SELECT evidence FROM task_transitions WHERE task_id = $1 AND to_status = 'AWAITING_HUMAN_APPROVAL'", [f.task.id]);
    expect(t16!.evidence).toContainEqual({ type: 'approval', id: f.approval.id });
  });

  it('a replayed request creates no second approval', async () => {
    const f = await awaitingApproval();
    await h.t.app.get(WorkflowHooks).effect('approvals.request_merge', { taskId: f.task.id });
    expect(await mergeApprovals(f.task.id)).toHaveLength(1);
    expect((await taskRow(f.task.id)).status).toBe('AWAITING_HUMAN_APPROVAL');
  });

  it('a task blocked before the request gets it when restored into QA_PASSED (T22)', async () => {
    const f = await qaPassed();
    const wf = h.t.app.get(WorkflowService);
    await wf.transition({ taskId: f.task.id, to: 'BLOCKED', actor: h.po, expectedVersion: (await taskRow(f.task.id)).version, reason: 'hold' });
    await h.relay(); // T13's effect finds the task blocked: nothing
    expect(await mergeApprovals(f.task.id)).toHaveLength(0);
    await wf.transition({ taskId: f.task.id, to: 'QA_PASSED', actor: h.po, expectedVersion: (await taskRow(f.task.id)).version });
    await h.relay();
    expect(await mergeApprovals(f.task.id)).toHaveLength(1);
    expect((await taskRow(f.task.id)).status).toBe('AWAITING_HUMAN_APPROVAL');
  });
});

const H2 = 'b'.repeat(40);
const snap = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  state: 'open', merged: false, mergedSha: null, mergedBy: null, headSha: H, draft: false, closedBy: null, githubUpdatedAt: null, ...over,
});
/** GitHub reports the pull request merged at `head` (the PO merges on GitHub, doc 12 §5.3). */
async function mergeOnGithub(prId: string, head = H) {
  await h.t.app.get(PullRequestSyncService).apply(prId, snap({ state: 'closed', merged: true, mergedSha: 'f'.repeat(40), mergedBy: 'po', closedBy: 'po', headSha: head }));
  await h.relay();
}
let po: Awaited<ReturnType<typeof login>>;
let secret = '';
const decide = (id: string, decision: 'approve' | 'reject', body: Record<string, unknown> = {}) =>
  po.agent.post(`/api/v1/approvals/${id}/${decision}`).set('x-csrf-token', po.csrf).send(body);
/** Enrols the PO's TOTP once (the first test checks the unenrolled refusal before it). */
async function enrolled() {
  if (secret) return;
  secret = (await po.agent.post('/api/v1/auth/totp/enroll').set('x-csrf-token', po.csrf)).body.secret as string;
  expect((await po.agent.post('/api/v1/auth/totp/verify').set('x-csrf-token', po.csrf).send({ code: totp(secret) })).status).toBe(204);
}
const approve = async (id: string) => {
  await enrolled();
  return decide(id, 'approve', { totpCode: totp(secret) });
};

describe('deciding a merge approval (IN-108; M5 AC 6)', () => {
  beforeAll(async () => {
    po = await login(h.t);
  });

  it('needs TOTP: an unenrolled PO, a missing code and a wrong code are refused; a fresh code approves it', async () => {
    const f = await awaitingApproval();
    if (!secret) expect((await decide(f.approval.id, 'approve')).body).toMatchObject({ code: 'MFA_REQUIRED' });
    await enrolled();
    expect((await decide(f.approval.id, 'approve')).status).toBe(401);
    const wrong = await decide(f.approval.id, 'approve', { totpCode: totp(secret) === '000000' ? '111111' : '000000' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe('MFA_REQUIRED'); // IN-138: the session stays valid
    expect((await mergeApprovals(f.task.id))[0]).toMatchObject({ status: 'pending' });
    const res = await approve(f.approval.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await mergeApprovals(f.task.id))[0]).toMatchObject({ status: 'approved', decided_by: po.user.id, mfa_verified: true });
    expect((await taskRow(f.task.id)).status).toBe('AWAITING_HUMAN_APPROVAL'); // the PO merges on GitHub (doc 12 §5)
  });

  it('the PO can withdraw an approved merge before GitHub merges it: the task goes back to the developer with the note (IN-141)', async () => {
    const f = await awaitingApproval();
    expect((await approve(f.approval.id)).status).toBe(200);
    const withdraw = (body: Record<string, unknown>) => po.agent.post(`/api/v1/approvals/${f.approval.id}/withdraw`).set('x-csrf-token', po.csrf).send(body);
    expect((await withdraw({ totpCode: totp(secret) })).status).toBe(400); // a note is needed for the developer
    const noCode = await withdraw({ note: 'Resolve all the comments first.' });
    expect(noCode.status).toBe(401);
    expect(noCode.body.code).toBe('MFA_REQUIRED');
    const res = await withdraw({ note: 'Resolve all the comments first.', totpCode: totp(secret) });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ id: f.approval.id, status: 'rejected', decisionNote: 'Resolve all the comments first.' });
    expect(await q("SELECT action FROM audit.events WHERE subject_id = $1 AND action = 'approval.withdrawn'", [f.approval.id])).toHaveLength(1);
    await h.relay();
    expect((await taskRow(f.task.id)).status).toBe('IN_PROGRESS');
    const dev = await runsOf(f.task.id, 'implementation');
    expect(dev.at(-1)!.input).toMatchObject({ mergeRejection: { note: 'Resolve all the comments first.', headSha: H } });
    // Once withdrawn it can't be withdrawn again, and a GitHub merge now is an unapproved one.
    expect((await withdraw({ note: 'again', totpCode: totp(secret) })).status).toBe(409);
  });

  it('a pending approval is rejected, not withdrawn; a merged pull request can no longer be withdrawn (IN-141)', async () => {
    const f = await awaitingApproval();
    await enrolled();
    const withdraw = (id: string) => po.agent.post(`/api/v1/approvals/${id}/withdraw`).set('x-csrf-token', po.csrf).send({ note: 'stop', totpCode: totp(secret) });
    expect((await withdraw(f.approval.id)).body).toMatchObject({ status: 409, code: 'INVALID_TRANSITION' });
    expect((await approve(f.approval.id)).status).toBe(200);
    await mergeOnGithub(f.pr.id);
    expect((await withdraw(f.approval.id)).status).toBe(409);
    expect((await mergeApprovals(f.task.id))[0]).toMatchObject({ status: 'approved' });
  });

  it('approving merges the approved SHA on GitHub through the App, then MERGED and DONE (IN-143)', async () => {
    const f = await awaitingApproval();
    expect((await approve(f.approval.id)).status).toBe(200);
    await h.deliver();
    await h.deliver();
    expect(h.fake.merges).toEqual([expect.objectContaining({ number: f.pr.number, sha: H, merge_method: 'merge' })]);
    expect((await taskRow(f.task.id)).status).toBe('DONE');
    const [t17] = await q<{ evidence: { type: string; id: string }[] }>("SELECT evidence FROM task_transitions WHERE task_id = $1 AND to_status = 'MERGED'", [f.task.id]);
    expect(t17!.evidence).toContainEqual({ type: 'approval', id: f.approval.id });
  });

  it('IN-163: a task with an approved workflow change is merged with a token that may merge workflows', async () => {
    const f = await awaitingApproval();
    const perms = h.fake.installations[0]!.permissions;
    perms.workflows = 'write';
    try {
      await q(
        `INSERT INTO approvals (id, project_id, kind, subject_type, subject_id, summary, details, requested_by, status, decided_by, decided_at)
         SELECT gen_random_uuid(), project_id, 'sensitive_operation', 'task', id, 'Workflow change', $2::jsonb, '{"type":"system","component":"github-sync"}', 'approved', $3, now()
         FROM tasks WHERE id = $1`,
        [f.task.id, JSON.stringify({ operation: 'workflow_change', files: [{ path: '.github/workflows/ci.yml', blobSha: 'b'.repeat(40) }] }), po.user.id],
      );
      expect((await approve(f.approval.id)).status).toBe(200);
      await h.deliver();
      await h.deliver();
      expect(h.fake.merges).toEqual([expect.objectContaining({ number: f.pr.number, sha: H })]);
      expect(h.fake.minted.map((m) => (m.body as { permissions: Record<string, string> }).permissions)).toContainEqual({ contents: 'write', pull_requests: 'write', workflows: 'write' });
    } finally {
      delete perms.workflows;
    }
  });

  it('an approval decided before the platform merged by itself is merged by the catch-up at start (IN-143)', async () => {
    const f = await awaitingApproval();
    await enrolled();
    // Decided by an earlier release: approved with TOTP, but no merge was ever queued.
    await q("UPDATE approvals SET status = 'approved', decided_by = $2, decided_at = now(), mfa_verified = true WHERE id = $1", [f.approval.id, po.user.id]);
    await h.t.app.get(PullRequestMergeService).catchUp();
    await h.deliver();
    await h.deliver();
    expect(h.fake.merges).toEqual([expect.objectContaining({ number: f.pr.number, sha: H })]);
    expect((await taskRow(f.task.id)).status).toBe('DONE');
  });

  it('a merge GitHub refuses leaves the task awaiting it and records why; the PO can still merge by hand (IN-143)', async () => {
    const f = await awaitingApproval();
    h.fake.mergeRefusal = 'At least 1 approving review is required by reviewers with write access.';
    expect((await approve(f.approval.id)).status).toBe(200);
    await h.deliver();
    expect(h.fake.merges).toHaveLength(0);
    expect((await taskRow(f.task.id)).status).toBe('AWAITING_HUMAN_APPROVAL');
    const [refused] = await q<{ data: { detail: string; approvalId: string } }>(
      "SELECT data FROM audit.events WHERE action = 'pull_request.merge_refused' AND subject_id = $1", [f.pr.id]);
    expect(refused!.data).toMatchObject({ approvalId: f.approval.id, detail: expect.stringContaining('approving review is required') });
    await mergeOnGithub(f.pr.id);
    expect((await taskRow(f.task.id)).status).toBe('DONE');
  });

  it('a merge refused for conflicts with main merges main, leaves the conflicts to the developer and sends the task back (IN-149)', async () => {
    const f = await awaitingApproval();
    h.fake.mergeRefusal = 'Pull Request has merge conflicts';
    h.answerUpdateBase({ updated: false, conflict: true, inProgress: true, conflicts: ['package-lock.json', 'vitest.config.ts'], baseSha: 'c'.repeat(40), headSha: H });
    try {
      expect((await approve(f.approval.id)).status).toBe(200);
      await h.deliver();
      await h.relay();
      const [call] = h.seen.filter((s) => s.path.endsWith('/git:update-base'));
      expect(call!.body).toMatchObject({ defaultBranch: 'main', keepConflicts: true });
      expect((await mergeApprovals(f.task.id))[0]).toMatchObject({ id: f.approval.id, status: 'superseded' });
      expect((await taskRow(f.task.id)).status).toBe('IN_PROGRESS');
      const dev = await runsOf(f.task.id, 'implementation');
      expect(dev.at(-1)!.input).toMatchObject({ baseMerge: { defaultBranch: 'main', conflicts: ['package-lock.json', 'vitest.config.ts'] } });
      const [t] = await q<{ actor: { component: string }; reason: string }>(
        "SELECT actor, reason FROM task_transitions WHERE task_id = $1 AND from_status = 'AWAITING_HUMAN_APPROVAL' AND to_status = 'CHANGES_REQUESTED'", [f.task.id]);
      expect(t).toMatchObject({ actor: { component: 'github-merge' }, reason: expect.stringContaining('package-lock.json') });
    } finally {
      h.answerUpdateBase(null);
    }
  });

  it('an escalated task gets a resume_escalated approval; approving it with a note lifts the block with fresh cycles (IN-150)', async () => {
    const f = await awaitingApproval();
    await q(`UPDATE tasks SET status = 'BLOCKED', status_before_block = 'CHANGES_REQUESTED', blocked_reason = 'ESCALATED', review_cycles = 3 WHERE id = $1`, [f.task.id]);
    const policy = h.t.app.get(EscalationApprovalPolicy);
    await policy.catchUp();
    await policy.catchUp(); // a second start asks no second time
    const pending = await q<{ id: string; summary: string; status: string }>(
      "SELECT id, summary, status FROM approvals WHERE subject_id = $1 AND kind = 'resume_escalated'", [f.task.id]);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ status: 'pending', summary: expect.stringContaining('Resume') });
    const res = await approve(pending[0]!.id).then(async () => {
      return decide(pending[0]!.id, 'approve', { totpCode: totp(secret), note: 'x' });
    });
    expect(res.status).toBe(409); // already decided by the first call
    await h.relay();
    await h.relay(); // the resume effect, then T11's
    const after = await taskRow(f.task.id);
    expect(after).toMatchObject({ status: 'IN_PROGRESS', review_cycles: 0 });
  });

  it('the PO sends a task blocked in QA back to the developer with a note: a developer run with the note (IN-159)', async () => {
    const f = await awaitingApproval();
    await q(`UPDATE tasks SET status = 'BLOCKED', status_before_block = 'QA_IN_PROGRESS', blocked_reason = 'QA run FAILED: QA_NEEDS_DECISION' WHERE id = $1`, [f.task.id]);
    const note = 'AC-3: add a pytest test that starts the service as a subprocess without DATABASE_URL';
    const res = await po.agent.post(`/api/v1/tasks/${f.task.id}/transitions`).set('x-csrf-token', po.csrf)
      .set('if-match', `"${(await taskRow(f.task.id)).version}"`).send({ to: 'CHANGES_REQUESTED', reason: note });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await h.relay();
    await h.relay();
    expect((await taskRow(f.task.id)).status).toBe('IN_PROGRESS');
    const dev = await runsOf(f.task.id, 'implementation');
    expect(dev.at(-1)!.input).toMatchObject({ productOwnerNotes: expect.arrayContaining([expect.objectContaining({ note, fromStatus: 'BLOCKED' })]) });
  });

  it('approving a resume_escalated approval with a note gives the developer the note (IN-150)', async () => {
    const f = await awaitingApproval();
    await q(`UPDATE tasks SET status = 'BLOCKED', status_before_block = 'CHANGES_REQUESTED', blocked_reason = 'ESCALATED', review_cycles = 3 WHERE id = $1`, [f.task.id]);
    await h.t.app.get(EscalationApprovalPolicy).catchUp();
    const [a] = await q<{ id: string }>("SELECT id FROM approvals WHERE subject_id = $1 AND kind = 'resume_escalated'", [f.task.id]);
    await enrolled();
    expect((await decide(a!.id, 'approve', { totpCode: totp(secret), note: 'AC-2 accepted; add a root build script' })).status).toBe(200);
    await h.relay();
    await h.relay();
    expect((await taskRow(f.task.id)).status).toBe('IN_PROGRESS');
    const dev = await runsOf(f.task.id, 'implementation');
    expect(dev.at(-1)!.input).toMatchObject({ productOwnerNotes: [expect.objectContaining({ note: 'AC-2 accepted; add a root build script', fromStatus: 'BLOCKED' })] });
  });

  it('GitHub merging the approved SHA → MERGED (T17, with the approval as evidence), then DONE', async () => {
    const f = await awaitingApproval();
    expect((await approve(f.approval.id)).status).toBe(200);
    await mergeOnGithub(f.pr.id);
    expect((await taskRow(f.task.id)).status).toBe('DONE');
    const [t17] = await q<{ evidence: { type: string; id: string }[] }>("SELECT evidence FROM task_transitions WHERE task_id = $1 AND to_status = 'MERGED'", [f.task.id]);
    expect(t17!.evidence).toContainEqual({ type: 'approval', id: f.approval.id });
  });

  it('an approval is invalid once the PR head changed: T20 supersedes it, and a merge of the new head never reaches MERGED', async () => {
    const f = await awaitingApproval();
    expect((await approve(f.approval.id)).status).toBe(200);
    await h.t.app.get(PullRequestSyncService).apply(f.pr.id, snap({ headSha: H2 }));
    await h.relay();
    expect((await mergeApprovals(f.task.id))[0]).toMatchObject({ status: 'superseded' });
    expect((await taskRow(f.task.id)).status).toBe('IN_REVIEW');
    await mergeOnGithub(f.pr.id, H2);
    const t = await taskRow(f.task.id);
    expect(t).toMatchObject({ status: 'BLOCKED' });
    expect(String(t.blocked_reason)).toContain('MERGED_WITHOUT_AETHER_APPROVAL');
    expect(await q("SELECT 1 FROM task_transitions WHERE task_id = $1 AND to_status = 'MERGED'", [f.task.id])).toHaveLength(0);
  });

  it('approving after the head moved, before T20 ran, is 409 STALE_APPROVAL and supersedes the approval', async () => {
    const f = await awaitingApproval();
    await q('UPDATE pull_requests SET head_sha = $2 WHERE id = $1', [f.pr.id, H2]);
    const res = await approve(f.approval.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('STALE_APPROVAL');
    expect((await mergeApprovals(f.task.id))[0]).toMatchObject({ status: 'superseded', decided_by: null });
  });

  it('a rejection needs a note; it sends the task back to the same developer with the note (T18)', async () => {
    const f = await awaitingApproval();
    await enrolled();
    expect((await decide(f.approval.id, 'reject', { totpCode: totp(secret) })).status).toBe(400);
    const res = await decide(f.approval.id, 'reject', { totpCode: totp(secret), note: 'Use streaming for large exports.' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await h.relay();
    expect(await q("SELECT 1 FROM task_transitions WHERE task_id = $1 AND to_status = 'CHANGES_REQUESTED'", [f.task.id])).toHaveLength(1);
    expect((await taskRow(f.task.id)).status).toBe('IN_PROGRESS');
    const dev = await runsOf(f.task.id, 'implementation');
    expect(dev).toHaveLength(2);
    expect(dev[1]!.input).toMatchObject({ mergeRejection: { note: 'Use streaming for large exports.', headSha: H } });
  });

  it("a rejection carries the review's and the security review's open comments, though neither asked for changes (IN-139)", async () => {
    const f = await awaitingApproval();
    const [code] = await q<{ id: string; run_id: string; reviewer_agent_id: string; pull_request_id: string }>(
      "SELECT r.id, r.run_id, r.reviewer_agent_id, r.pull_request_id FROM reviews r JOIN pull_requests p ON p.id = r.pull_request_id WHERE p.task_id = $1 AND r.kind = 'code'", [f.task.id]);
    await q(
      `INSERT INTO review_findings (id, review_id, severity, category, file, line, title, rationale, suggestion, blocking)
       VALUES (gen_random_uuid(), $1, 'LOW', 'robustness', 'scripts/typecheck.mjs', 7, 'Wrapper hides spawn errors', 'A failed spawn exits 0.', 'Exit non-zero on error.', false)`, [code!.id]);
    const [repo] = await q<{ repository_id: string }>('SELECT repository_id FROM pull_requests WHERE id = $1', [code!.pull_request_id]);
    const [sec] = await q<{ id: string }>(
      `INSERT INTO reviews (id, pull_request_id, run_id, reviewer_agent_id, kind, head_sha, outcome, summary, report)
       VALUES (gen_random_uuid(), $1, $2, $3, 'security', $4, 'PASS_WITH_FINDINGS', 'minor findings', '{}') RETURNING id`,
      [code!.pull_request_id, code!.run_id, code!.reviewer_agent_id, H]);
    await q(
      `INSERT INTO security_findings (id, review_id, repository_id, head_sha, source, severity, title, details)
       VALUES (gen_random_uuid(), $1, $2, $3, 'manual', 'LOW', 'Caret range on typescript', '{"remediation":"Pin it."}')`, [sec!.id, repo!.repository_id, H]);
    await enrolled();
    expect((await decide(f.approval.id, 'reject', { totpCode: totp(secret), note: 'Resolve all the review and security comments.' })).status).toBe(200);
    await h.relay();
    const dev = await runsOf(f.task.id, 'implementation');
    expect(dev[1]!.input).toMatchObject({
      mergeRejection: { note: 'Resolve all the review and security comments.' },
      review: { findings: [expect.objectContaining({ title: 'Wrapper hides spawn errors', blocking: false })] },
      securityFindings: [expect.objectContaining({ title: 'Caret range on typescript', remediation: 'Pin it.' })],
    });
  });

  it('a developer cycle that ends on the head the PO declined fails NO_CHANGES_SINCE_REVIEW', async () => {
    const f = await awaitingApproval();
    await enrolled();
    expect((await decide(f.approval.id, 'reject', { totpCode: totp(secret), note: 'Not like this.' })).status).toBe(200);
    await h.relay();
    const [dev] = await q<{ id: string }>("SELECT id FROM agent_runs WHERE task_id = $1 AND purpose = 'implementation' AND status = 'QUEUED'", [f.task.id]);
    h.setHead(f.workspace.id, H);
    const token = await claim(h.t, dev!.id);
    await h.testRun(f.workspace.id, 'unit', H);
    const [ws] = await q<{ branch: string }>('SELECT branch FROM workspaces WHERE id = $1', [f.workspace.id]);
    const [criterion] = await q<{ id: string }>('SELECT id FROM acceptance_criteria WHERE task_id = $1', [f.task.id]);
    await ok(dev!.id, {
      taskId: f.task.id, branch: ws!.branch, headSha: H, objective: 'x', summary: 'x', filesChanged: [], technicalDecisions: [], testsExecuted: [],
      acceptanceCriteria: [{ criterionId: criterion!.id, status: 'met', evidence: 'x' }], addressedFindings: [], knownLimitations: [], newDependencies: [],
    }, 'outputs/ImplementationReport@1', token);
    const [run] = await q<{ status: string; error: { code?: string } }>('SELECT status, error FROM agent_runs WHERE id = $1', [dev!.id]);
    expect(run).toMatchObject({ status: 'FAILED', error: { code: 'NO_CHANGES_SINCE_REVIEW' } });
  });
});

describe('no path to MERGED without a PO-approved, SHA-bound merge approval (IN-110; M5 AC 7)', () => {
  beforeAll(async () => {
    // The PO's session from the block above (once enrolled, a new login needs a code), or a first login when run alone.
    po ??= secret ? await login(h.t, totp(secret)) : await login(h.t);
  });
  const neverMerged = async (taskId: string) => {
    expect(await q("SELECT 1 FROM task_transitions WHERE task_id = $1 AND to_status = 'MERGED'", [taskId])).toHaveLength(0);
    const t = await taskRow(taskId);
    expect(t.status).not.toBe('MERGED');
    return t;
  };

  it('the PO moving the task to MERGED through the API is refused (only the GitHub merge, as SYS, makes T17)', async () => {
    const f = await awaitingApproval();
    expect((await approve(f.approval.id)).status).toBe(200);
    const t = await taskRow(f.task.id);
    const res = await po.agent.post(`/api/v1/tasks/${f.task.id}/transitions`).set('x-csrf-token', po.csrf).set('If-Match', `"${t.version}"`)
      .send({ to: 'MERGED', approvalId: f.approval.id });
    expect(res.status).toBe(409);
    await neverMerged(f.task.id);
  });

  it("an agent's tokens cannot decide an approval: the runtime's service token and a run's capability token are 401", async () => {
    const f = await awaitingApproval();
    // A run's capability token: an echo run the PO queues, as the runtime claims it.
    const run = await po.agent.post('/api/v1/runs').set('x-csrf-token', po.csrf).set('Idempotency-Key', `merge-${f.task.id}`)
      .send({ agentKey: 'echo', purpose: 'test', input: { durationSeconds: 0 } });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const tokens = [...Object.values(h.t.config.serviceTokens), await claim(h.t, run.body.id as string)];
    for (const token of tokens) {
      const res = await h.t.http.post(`/api/v1/approvals/${f.approval.id}/approve`).set(bearer(token)).send({ totpCode: '123456' });
      expect(res.status).toBe(401);
    }
    expect((await mergeApprovals(f.task.id))[0]).toMatchObject({ status: 'pending' });
  });

  it('a GitHub merge while the approval is pending → BLOCKED (MERGED_WITHOUT_AETHER_APPROVAL), never MERGED', async () => {
    const f = await awaitingApproval();
    await mergeOnGithub(f.pr.id);
    const t = await neverMerged(f.task.id);
    expect(t.status).toBe('BLOCKED');
    expect(String(t.blocked_reason)).toContain('MERGED_WITHOUT_AETHER_APPROVAL');
  });

  it('a GitHub merge after the PO rejected → BLOCKED, never MERGED', async () => {
    const f = await awaitingApproval();
    await enrolled();
    expect((await decide(f.approval.id, 'reject', { totpCode: totp(secret), note: 'No.' })).status).toBe(200);
    await h.relay();
    await mergeOnGithub(f.pr.id);
    expect((await neverMerged(f.task.id)).status).toBe('BLOCKED');
  });

  it('an approval written to the database, not decided through the API, never satisfies T17', async () => {
    for (const decidedBy of [null, 'owner'] as const) {
      const f = await awaitingApproval();
      const [owner] = await q<{ id: string }>("SELECT id FROM users WHERE role = 'owner' LIMIT 1");
      // No decider, or the owner as decider but without the TOTP step-up.
      await q("UPDATE approvals SET status = 'approved', decided_at = now(), decided_by = $2 WHERE id = $1", [f.approval.id, decidedBy ? owner!.id : null]);
      await mergeOnGithub(f.pr.id);
      const t = await neverMerged(f.task.id);
      expect(t.status).toBe('BLOCKED');
      expect(String(t.blocked_reason)).toContain('merge approval was not decided by a human');
    }
  });
});

describe('final review: a decision while the task is blocked waits for the restore (I1)', () => {
  beforeAll(async () => {
    po ??= secret ? await login(h.t, totp(secret)) : await login(h.t);
  });
  const block = async (taskId: string) => {
    const t = await taskRow(taskId);
    await h.t.app.get(WorkflowService).transition({ taskId, to: 'BLOCKED', actor: h.po, expectedVersion: t.version, reason: 'hold' });
  };
  const restore = async (taskId: string) => {
    const t = await taskRow(taskId);
    await h.t.app.get(WorkflowService).transition({ taskId, to: 'AWAITING_HUMAN_APPROVAL', actor: h.po, expectedVersion: t.version });
    await h.relay();
  };

  it('approving while BLOCKED is 409 and leaves the approval pending; after T22 it approves and the merge ends the task', async () => {
    const f = await awaitingApproval();
    await block(f.task.id);
    const res = await approve(f.approval.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('APPROVAL_NOT_DECIDABLE');
    expect((await mergeApprovals(f.task.id))[0]).toMatchObject({ status: 'pending' });
    await restore(f.task.id);
    expect((await approve(f.approval.id)).status).toBe(200);
    await mergeOnGithub(f.pr.id);
    expect((await taskRow(f.task.id)).status).toBe('DONE');
  });

  it('rejecting while BLOCKED is 409 too; after T22 the rejection reaches the developer', async () => {
    const f = await awaitingApproval();
    await enrolled();
    await block(f.task.id);
    expect((await decide(f.approval.id, 'reject', { totpCode: totp(secret), note: 'Later.' })).status).toBe(409);
    await restore(f.task.id);
    expect((await decide(f.approval.id, 'reject', { totpCode: totp(secret), note: 'Later.' })).status).toBe(200);
    await h.relay();
    expect((await taskRow(f.task.id)).status).toBe('IN_PROGRESS');
  });

  it('a GitHub merge that blocked the task leaves the approval undecidable, so it cannot count after the fact', async () => {
    const f = await awaitingApproval();
    await mergeOnGithub(f.pr.id);
    expect((await taskRow(f.task.id)).status).toBe('BLOCKED');
    expect((await approve(f.approval.id)).status).toBe(409);
    expect((await mergeApprovals(f.task.id))[0]).toMatchObject({ status: 'pending' });
  });
});
