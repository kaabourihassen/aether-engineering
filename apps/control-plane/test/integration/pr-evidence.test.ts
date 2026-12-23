import { randomUUID } from 'node:crypto';
import { login } from './harness.js';
import { H, usePrHarness } from './pr-harness.js';
import { awaitingApproval, qaPassed } from './quality-sim.js';

/** M6b (IN-117): the pull request list, its evidence chain at the head, and its reviews with their findings. */
const h = usePrHarness();
const { q } = h;
let po: Awaited<ReturnType<typeof login>>;
const get = async (path: string, status = 200) => {
  po ??= await login(h.t);
  const res = await po.agent.get(path);
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
};
const codeReview = async (prId: string) =>
  (await q<{ id: string; run_id: string; reviewer_agent_id: string }>("SELECT id, run_id, reviewer_agent_id FROM reviews WHERE pull_request_id = $1 AND kind = 'code'", [prId]))[0]!;
/** A BLOCK security review at the head with one open HIGH, and the head marked security-sensitive. */
async function blockedSecurity(prId: string, repoId: string) {
  const code = await codeReview(prId);
  const id = randomUUID();
  await q(
    `INSERT INTO reviews (id, pull_request_id, run_id, reviewer_agent_id, kind, head_sha, outcome, summary, report, created_at)
     VALUES ($1, $2, $3, $4, 'security', $5, 'BLOCK', 'a shell injection', '{}', now() + interval '1 second')`,
    [id, prId, code.run_id, code.reviewer_agent_id, H],
  );
  await q(
    `INSERT INTO security_findings (id, review_id, repository_id, head_sha, source, severity, file, line, title, details)
     VALUES (gen_random_uuid(), $1, $2, $3, 'manual', 'HIGH', 'src/export.ts', 3, 'Command injection', '{}')`,
    [id, repoId, H],
  );
  await q(`UPDATE pull_requests SET security_sha = head_sha, security_reasons = '["auth"]' WHERE id = $1`, [prId]);
  return id;
}

describe('the pull request evidence chain (M6b)', () => {
  it('the PR detail shows the evidence chain at the head; only the approval is missing while it is pending', async () => {
    const f = await awaitingApproval(h);
    const pr = await get(`/api/v1/pull-requests/${f.pr.id}`);
    expect(pr).toMatchObject({
      id: f.pr.id, number: f.pr.number, headSha: H, task: { id: f.task.id, key: f.task.key, status: 'AWAITING_HUMAN_APPROVAL' },
      securityRequired: false, securityReasons: [],
      evidence: {
        headSha: H, review: { outcome: 'APPROVED', blockingFindings: 0 }, security: null, qa: { verdict: 'PASSED', allCriteriaVerified: true },
        approval: { id: f.approval.id, status: 'pending', decidedAt: null }, missing: ['approval'],
      },
    });
    expect(pr.evidence.testRuns.some((r: { exitCode: number }) => r.exitCode === 0)).toBe(true);
    for (const k of ['githubNodeId', 'etag', 'bodySha256', 'checksEtag', 'securitySha']) expect(pr).not.toHaveProperty(k);
  });

  it('after a new head the old review and QA no longer count', async () => {
    const f = await awaitingApproval(h);
    await q('UPDATE pull_requests SET head_sha = $2 WHERE id = $1', [f.pr.id, 'd'.repeat(40)]);
    const { evidence } = await get(`/api/v1/pull-requests/${f.pr.id}`);
    expect(evidence).toMatchObject({ headSha: 'd'.repeat(40), review: null, qa: null, approval: null, testRuns: [] });
    expect(evidence.missing).toEqual(expect.arrayContaining(['review', 'qa', 'tests', 'approval']));
  });

  it('a failing check and a required security review with an open HIGH show as missing', async () => {
    const f = await awaitingApproval(h);
    await q(
      `INSERT INTO pr_check_suites (id, pull_request_id, head_sha, github_suite_id, app_slug, status, conclusion) VALUES (gen_random_uuid(), $1, $2, 991, 'github-actions', 'completed', 'failure')`,
      [f.pr.id, H],
    );
    await blockedSecurity(f.pr.id, f.repo.id);
    const pr = await get(`/api/v1/pull-requests/${f.pr.id}`);
    expect(pr).toMatchObject({ securityRequired: true, securityReasons: ['auth'], evidence: { security: { outcome: 'BLOCK', openBlockingFindings: 1 } } });
    expect(pr.evidence.checks).toEqual([{ appSlug: 'github-actions', status: 'completed', conclusion: 'failure' }]);
    expect(pr.evidence.missing).toEqual(expect.arrayContaining(['security', 'ci']));
  });

  it('final review I-1: each link follows the merge guards, not only the outcome', async () => {
    const f = await awaitingApproval(h);
    const missing = async () => (await get(`/api/v1/pull-requests/${f.pr.id}`)).evidence.missing as string[];
    expect(await missing()).toEqual(['approval']);
    // tests: a dirty run is not green evidence (testRunsGreenOnHead)
    await q('UPDATE test_runs SET dirty = true WHERE workspace_id = $1', [f.workspace.id]);
    expect(await missing()).toContain('tests');
    await q('UPDATE test_runs SET dirty = false WHERE workspace_id = $1', [f.workspace.id]);
    // ci: a cancelled suite fails ciNotFailing
    await q(
      `INSERT INTO pr_check_suites (id, pull_request_id, head_sha, github_suite_id, app_slug, status, conclusion) VALUES (gen_random_uuid(), $1, $2, 992, 'github-actions', 'completed', 'cancelled')`,
      [f.pr.id, H],
    );
    expect(await missing()).toContain('ci');
    await q('DELETE FROM pr_check_suites WHERE pull_request_id = $1', [f.pr.id]);
    // review: an approving review with an open blocking finding
    const code = await codeReview(f.pr.id);
    await q(
      `INSERT INTO review_findings (id, review_id, severity, category, title, rationale, blocking) VALUES (gen_random_uuid(), $1, 'HIGH', 'correctness', 'Loses rows', 'x', true)`,
      [code.id],
    );
    expect(await missing()).toContain('review');
    await q("UPDATE review_findings SET status = 'fixed' WHERE review_id = $1", [code.id]);
    // qa: PASSED without every criterion verified
    await q('UPDATE qa_reports SET all_criteria_verified = false WHERE task_id = $1', [f.task.id]);
    expect(await missing()).toContain('qa');
    await q('UPDATE qa_reports SET all_criteria_verified = true WHERE task_id = $1', [f.task.id]);
    // approval: approved by the owner but without a fresh TOTP does not count; with it, it does
    const [owner] = await q<{ id: string }>("SELECT id FROM users WHERE role = 'owner' LIMIT 1");
    await q("UPDATE approvals SET status = 'approved', decided_by = $2, decided_at = now(), mfa_verified = false WHERE id = $1", [f.approval.id, owner!.id]);
    expect(await missing()).toEqual(['approval']);
    await q('UPDATE approvals SET mfa_verified = true WHERE id = $1', [f.approval.id]);
    expect(await missing()).toEqual([]);
  });

  it("the project's pull requests list each PR with its status at the head; another project's are absent", async () => {
    const a = await qaPassed(h);
    await qaPassed(h);
    const { items } = await get(`/api/v1/projects/${a.task.projectId}/pull-requests`);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: a.pr.id, task: { id: a.task.id, key: a.task.key, title: a.task.title }, status: { review: 'APPROVED', qa: 'PASSED', security: 'not_required' },
    });
    expect(items[0]).not.toHaveProperty('githubNodeId');
  });

  it('reviews come with their findings', async () => {
    const f = await qaPassed(h);
    const code = await codeReview(f.pr.id);
    await q(
      `INSERT INTO review_findings (id, review_id, severity, category, file, line, title, rationale, blocking) VALUES (gen_random_uuid(), $1, 'MEDIUM', 'correctness', 'src/export.ts', 1, 'No quoting of commas', 'a,b breaks the CSV', false)`,
      [code.id],
    );
    const securityId = await blockedSecurity(f.pr.id, f.repo.id);
    const { items } = await get(`/api/v1/pull-requests/${f.pr.id}/reviews`);
    expect(items.map((r: { id: string }) => r.id)).toEqual([securityId, code.id]);
    expect(items[1]).toMatchObject({ kind: 'code', outcome: 'APPROVED', findings: [{ severity: 'MEDIUM', title: 'No quoting of commas', blocking: false, status: 'open' }], securityFindings: [] });
    expect(items[0]).toMatchObject({ kind: 'security', outcome: 'BLOCK', findings: [], securityFindings: [{ severity: 'HIGH', title: 'Command injection', status: 'open' }] });
  });

  it('unknown ids → 404, not a uuid → 400', async () => {
    await get(`/api/v1/pull-requests/${randomUUID()}`, 404);
    await get(`/api/v1/pull-requests/${randomUUID()}/reviews`, 404);
    await get(`/api/v1/projects/${randomUUID()}/pull-requests`, 404);
    await get('/api/v1/pull-requests/nope', 400);
  });
});
