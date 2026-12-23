import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { problems } from '../common/problem.js';
import { DB, type Db } from '../database/database.module.js';
import {
  approvals, artifacts, bugReports, prCheckSuites, projects, pullRequests, type PullRequestRow, type QaReportRow, qaReports, repositories,
  reviewFindings, type ReviewRow, reviews, type SecurityFindingRow, securityFindings, tasks, testRuns, users, workspaces,
} from '../database/schema.js';
import { publicPullRequest } from '../github/pull-requests.service.js';
import { CI_FAILING as GATE_CI_FAILING } from '../workflow/facts-loader.js';

const PR_LIST_LIMIT = 100;
const SECURITY_LIST_LIMIT = 200;
export interface SecurityFindingFilters { status?: SecurityFindingRow['status']; severity?: SecurityFindingRow['severity'] }
const APPROVING = ['APPROVED', 'APPROVED_WITH_COMMENTS'];
const SECURITY_PASSING = ['PASS', 'PASS_WITH_FINDINGS'];
/** The gate's failing conclusions (facts-loader, ciNotFailing) plus the merge request's `startup_failure` risk flag. */
const CI_FAILING = [...GATE_CI_FAILING, 'startup_failure'];
const TEST_RUNS_SHOWN = 50;
const BLOCKING_SEVERITIES = ['CRITICAL', 'HIGH'] as const;

export type EvidenceLink = 'review' | 'security' | 'qa' | 'tests' | 'ci' | 'approval';

export const securityFindingResponse = (f: SecurityFindingRow) => ({
  id: f.id, reviewId: f.reviewId, repositoryId: f.repositoryId, headSha: f.headSha, source: f.source, scanner: f.scanner, cwe: f.cwe,
  severity: f.severity, file: f.file, line: f.line, title: f.title, details: f.details, status: f.status, createdAt: f.createdAt.toISOString(),
});

/**
 * M6b (IN-117): read views of a project's pull requests, the evidence chain at a PR's current head (only records of
 * that head count), and its reviews with their findings.
 */
@Injectable()
export class QualityReadService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async listPullRequests(projectId: string) {
    await this.projectExists(projectId);
    const atHead = (kind: 'code' | 'security') => sql<string | null>`(
      SELECT r.outcome FROM reviews r
      WHERE r.pull_request_id = ${pullRequests.id} AND r.kind = ${kind} AND r.head_sha = ${pullRequests.headSha} AND NOT r.stale
      ORDER BY r.created_at DESC LIMIT 1)`;
    const rows = await this.db
      .select({
        pr: pullRequests, taskKey: tasks.key, taskTitle: tasks.title, taskStatus: tasks.status,
        review: atHead('code'), security: atHead('security'),
        securityEver: sql<boolean>`EXISTS (SELECT 1 FROM reviews r WHERE r.pull_request_id = ${pullRequests.id} AND r.kind = 'security')`,
        qa: sql<'PASSED' | 'FAILED' | null>`(
          SELECT q.verdict FROM qa_reports q
          WHERE q.pull_request_id = ${pullRequests.id} AND q.head_sha = ${pullRequests.headSha} AND NOT q.stale
          ORDER BY q.created_at DESC LIMIT 1)`,
      })
      .from(pullRequests)
      .innerJoin(tasks, eq(tasks.id, pullRequests.taskId))
      .where(eq(tasks.projectId, projectId))
      .orderBy(desc(pullRequests.createdAt), desc(pullRequests.id))
      .limit(PR_LIST_LIMIT);
    return rows.map((r) => ({
      ...publicPullRequest(r.pr),
      task: { id: r.pr.taskId, key: r.taskKey, title: r.taskTitle, status: r.taskStatus },
      status: {
        review: r.review,
        security: r.security ?? (securityRequired(r.pr, r.securityEver) ? null : 'not_required'),
        qa: r.qa,
      },
    }));
  }

  async pullRequest(id: string) {
    const pr = await this.pr(id);
    const head = pr.headSha;
    const [task] = await this.db.select({ id: tasks.id, key: tasks.key, title: tasks.title, status: tasks.status }).from(tasks).where(eq(tasks.id, pr.taskId));
    const [codeRow, securityRow, [qa], runs, checks, [approvalRow], [securityEver], testsGreen] = await Promise.all([
      this.latestReviewAt(pr.id, 'code', head),
      this.latestReviewAt(pr.id, 'security', head),
      this.db.select().from(qaReports)
        .where(and(eq(qaReports.pullRequestId, pr.id), eq(qaReports.headSha, head), eq(qaReports.stale, false)))
        .orderBy(desc(qaReports.createdAt)).limit(1),
      this.db.select({ r: testRuns }).from(testRuns).innerJoin(workspaces, eq(workspaces.id, testRuns.workspaceId))
        .where(and(eq(workspaces.taskId, pr.taskId), eq(testRuns.headSha, head)))
        .orderBy(desc(testRuns.startedAt)).limit(TEST_RUNS_SHOWN),
      this.db.select({ appSlug: prCheckSuites.appSlug, status: prCheckSuites.status, conclusion: prCheckSuites.conclusion }).from(prCheckSuites)
        .where(and(eq(prCheckSuites.pullRequestId, pr.id), eq(prCheckSuites.headSha, head)))
        .orderBy(prCheckSuites.appSlug, prCheckSuites.githubSuiteId),
      this.db.select({ a: approvals, deciderRole: users.role }).from(approvals).leftJoin(users, eq(users.id, approvals.decidedBy))
        .where(and(eq(approvals.subjectType, 'task'), eq(approvals.subjectId, pr.taskId), eq(approvals.kind, 'merge'), eq(approvals.boundSha, head)))
        .orderBy(desc(approvals.createdAt)).limit(1),
      this.db.select({ id: reviews.id }).from(reviews).where(and(eq(reviews.pullRequestId, pr.id), eq(reviews.kind, 'security'))).limit(1),
      this.suitesGreenAt(pr.taskId, head),
    ]);
    const approval = approvalRow?.a;
    const required = securityRequired(pr, Boolean(securityEver));
    const review = codeRow ? { ...reviewSummary(codeRow), blockingFindings: await this.blockingReviewFindings(codeRow.id) } : null;
    const openBlocking = securityRow ? await this.openBlockingSecurity(securityRow.id) : 0;
    const testRunsAtHead = runs.map(({ r }) => ({
      id: r.id, suite: r.suite, exitCode: r.exitCode, passed: r.passed, failed: r.failed, startedAt: r.startedAt.toISOString(),
    }));
    const missing: EvidenceLink[] = [];
    // Final review I-1: each link mirrors its guard in the task state machine (workflow/facts-loader.ts), not only the outcome.
    if (!review || !APPROVING.includes(review.outcome) || review.blockingFindings > 0) missing.push('review');
    if (required && !(securityRow && SECURITY_PASSING.includes(securityRow.outcome) && openBlocking === 0)) missing.push('security');
    if (qa?.verdict !== 'PASSED' || !qa.allCriteriaVerified) missing.push('qa');
    if (!testsGreen) missing.push('tests');
    if (checks.some((c) => c.status !== 'completed' || (c.conclusion !== null && CI_FAILING.includes(c.conclusion)))) missing.push('ci');
    // approvedByHuman: decided by the owner with a fresh TOTP code (doc 10 §3)
    if (approval?.status !== 'approved' || approvalRow?.deciderRole !== 'owner' || !approval.mfaVerified) missing.push('approval');
    return {
      ...publicPullRequest(pr),
      task: task!,
      securityRequired: required,
      securityReasons: pr.securitySha === head ? (pr.securityReasons ?? []) : [],
      evidence: {
        headSha: head,
        review,
        security: securityRow ? { ...reviewSummary(securityRow), blockingFindings: openBlocking, openBlockingFindings: openBlocking } : null,
        qa: qa ? { id: qa.id, verdict: qa.verdict, allCriteriaVerified: qa.allCriteriaVerified, createdAt: qa.createdAt.toISOString() } : null,
        testRuns: testRunsAtHead,
        checks,
        approval: approval
          ? { id: approval.id, status: approval.status, decidedAt: approval.decidedAt?.toISOString() ?? null, mfaVerified: approval.mfaVerified }
          : null,
        missing,
      },
    };
  }

  async reviews(pullRequestId: string) {
    await this.pr(pullRequestId);
    const rows = await this.db.select().from(reviews).where(eq(reviews.pullRequestId, pullRequestId)).orderBy(desc(reviews.createdAt), desc(reviews.id));
    const ids = rows.map((r) => r.id);
    const [findings, secFindings] = ids.length
      ? await Promise.all([
        this.db.select().from(reviewFindings).where(inArray(reviewFindings.reviewId, ids)),
        this.db.select().from(securityFindings).where(inArray(securityFindings.reviewId, ids)).orderBy(securityFindings.createdAt),
      ])
      : [[], []];
    return rows.map((r) => ({
      id: r.id, pullRequestId: r.pullRequestId, runId: r.runId, kind: r.kind, headSha: r.headSha, outcome: r.outcome, summary: r.summary,
      report: r.report, stale: r.stale, createdAt: r.createdAt.toISOString(),
      findings: findings.filter((f) => f.reviewId === r.id).map((f) => ({
        id: f.id, severity: f.severity, category: f.category, file: f.file, line: f.line, title: f.title, rationale: f.rationale,
        suggestion: f.suggestion, blocking: f.blocking, status: f.status, resolvedInSha: f.resolvedInSha, resolutionNote: f.resolutionNote,
      })),
      securityFindings: secFindings.filter((f) => f.reviewId === r.id).map(securityFindingResponse),
    }));
  }

  async qaReports(taskId: string) {
    const [task] = await this.db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId));
    if (!task) throw problems.notFound('Task');
    const rows = await this.db
      // qualified by hand: drizzle leaves columns unqualified in a single-table select, so `id` would be bug_reports.id
      .select({ r: qaReports, bugs: sql<number>`(SELECT count(*)::int FROM bug_reports b WHERE b.qa_report_id = qa_reports.id)` })
      .from(qaReports)
      .where(eq(qaReports.taskId, taskId))
      .orderBy(desc(qaReports.createdAt), desc(qaReports.id));
    return rows.map(({ r, bugs }) => qaSummary(r, bugs));
  }

  async qaReport(id: string) {
    const [r] = await this.db.select().from(qaReports).where(eq(qaReports.id, id));
    if (!r) throw problems.notFound('QA report');
    const bugs = await this.db.select().from(bugReports).where(eq(bugReports.qaReportId, id)).orderBy(bugReports.createdAt, bugReports.id);
    return {
      ...qaSummary(r, bugs.length),
      report: r.report,
      bugReports: bugs.map((b) => ({
        id: b.id, title: b.title, severity: b.severity, body: b.body, testRunId: b.testRunId, status: b.status, reproduced: b.reproduced,
        reproductionTestRunId: b.reproductionTestRunId, createdAt: b.createdAt.toISOString(),
      })),
    };
  }

  /** The signed record's facts and its artifacts' metadata; never the signature, the raw record or a storage path. */
  async testRun(id: string) {
    const [row] = await this.db.select({ r: testRuns, taskId: workspaces.taskId }).from(testRuns)
      .leftJoin(workspaces, eq(workspaces.id, testRuns.workspaceId)).where(eq(testRuns.id, id));
    if (!row) throw problems.notFound('Test run');
    const { r } = row;
    const roles = [['stdout', r.stdoutArtifactId], ['stderr', r.stderrArtifactId], ['junit', r.junitArtifactId]] as const;
    const ids = roles.map(([, a]) => a).filter((a): a is string => a !== null);
    const found = ids.length ? await this.db.select().from(artifacts).where(inArray(artifacts.id, ids)) : [];
    return {
      id: r.id, workspaceId: r.workspaceId, runId: r.runId, taskId: row.taskId ?? null, headSha: r.headSha, suite: r.suite, argv: r.argv,
      sandboxImage: r.sandboxImage, exitCode: r.exitCode, passed: r.passed, failed: r.failed, skipped: r.skipped, durationMs: r.durationMs,
      startedAt: r.startedAt.toISOString(), timedOut: r.timedOut, dirty: r.dirty, scriptsChanged: r.scriptsChanged, freshInstall: r.freshInstall,
      createdAt: r.createdAt.toISOString(),
      artifacts: roles.flatMap(([role, artifactId]) => {
        const a = found.find((x) => x.id === artifactId);
        return a ? [{ id: a.id, role, kind: a.kind, mediaType: a.mediaType, sizeBytes: a.sizeBytes, sha256: a.sha256, redacted: a.redacted }] : [];
      }),
    };
  }

  async securityFindings(projectId: string, filters: SecurityFindingFilters) {
    await this.projectExists(projectId);
    const rows = await this.db
      .select({ f: securityFindings, fullName: repositories.fullName })
      .from(securityFindings)
      .innerJoin(repositories, eq(repositories.id, securityFindings.repositoryId))
      .where(and(
        eq(repositories.projectId, projectId),
        filters.status ? eq(securityFindings.status, filters.status) : undefined,
        filters.severity ? eq(securityFindings.severity, filters.severity) : undefined,
      ))
      .orderBy(
        sql`CASE ${securityFindings.severity} WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END`,
        desc(securityFindings.createdAt), desc(securityFindings.id),
      )
      .limit(SECURITY_LIST_LIMIT);
    return rows.map(({ f, fullName }) => ({ ...securityFindingResponse(f), repositoryFullName: fullName }));
  }

  /**
   * testRunsGreenOnHead (facts-loader): every suite of the repository's execution profile has a clean, green run at
   * `head` in the task's write workspace (not timed out, not dirty, scripts unchanged, fresh install).
   */
  private async suitesGreenAt(taskId: string, head: string): Promise<boolean> {
    const [ws] = await this.db.select({ id: workspaces.id, profile: repositories.executionProfile }).from(workspaces)
      .innerJoin(repositories, eq(repositories.id, workspaces.repositoryId))
      .where(and(eq(workspaces.taskId, taskId), eq(workspaces.mode, 'write')))
      .orderBy(desc(workspaces.createdAt)).limit(1);
    if (!ws) return false;
    const suites = Object.keys(((ws.profile as { suites?: Record<string, unknown> }).suites) ?? {});
    if (!suites.length) return false;
    const rows = await this.db.selectDistinct({ suite: testRuns.suite }).from(testRuns)
      .where(and(
        eq(testRuns.workspaceId, ws.id), eq(testRuns.headSha, head), inArray(testRuns.suite, suites), eq(testRuns.exitCode, 0),
        eq(testRuns.timedOut, false), eq(testRuns.dirty, false), eq(testRuns.scriptsChanged, false), eq(testRuns.freshInstall, true),
      ));
    return rows.length === suites.length;
  }

  private async pr(id: string): Promise<PullRequestRow> {
    const [pr] = await this.db.select().from(pullRequests).where(eq(pullRequests.id, id));
    if (!pr) throw problems.notFound('Pull request');
    return pr;
  }

  private async projectExists(projectId: string): Promise<void> {
    const [p] = await this.db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId));
    if (!p) throw problems.notFound('Project');
  }

  private async latestReviewAt(prId: string, kind: 'code' | 'security', head: string): Promise<ReviewRow | null> {
    const [row] = await this.db.select().from(reviews)
      .where(and(eq(reviews.pullRequestId, prId), eq(reviews.kind, kind), eq(reviews.headSha, head), eq(reviews.stale, false)))
      .orderBy(desc(reviews.createdAt)).limit(1);
    return row ?? null;
  }

  private async blockingReviewFindings(reviewId: string): Promise<number> {
    const [row] = await this.db.select({ n: sql<number>`count(*)::int` }).from(reviewFindings)
      .where(and(eq(reviewFindings.reviewId, reviewId), eq(reviewFindings.blocking, true), eq(reviewFindings.status, 'open')));
    return row?.n ?? 0;
  }

  /** Doc 05 §5.9: open CRITICAL/HIGH findings of a security review block (as `openBlockingSecurityFindings`). */
  private async openBlockingSecurity(reviewId: string): Promise<number> {
    const [row] = await this.db.select({ n: sql<number>`count(*)::int` }).from(securityFindings)
      .where(and(eq(securityFindings.reviewId, reviewId), eq(securityFindings.status, 'open'), inArray(securityFindings.severity, [...BLOCKING_SEVERITIES])));
    return row?.n ?? 0;
  }
}

/** IN-103 / I-3: a head marked security-sensitive needs a security review, and once a PR had one every later head does. */
const securityRequired = (pr: PullRequestRow, hadSecurityReview: boolean) => pr.securitySha !== null || hadSecurityReview;
const qaSummary = (r: QaReportRow, bugs: number) => ({
  id: r.id, taskId: r.taskId, pullRequestId: r.pullRequestId, runId: r.runId, headSha: r.headSha, verdict: r.verdict,
  allCriteriaVerified: r.allCriteriaVerified, stale: r.stale, createdAt: r.createdAt.toISOString(), bugs,
});
const reviewSummary = (r: ReviewRow) => ({ id: r.id, outcome: r.outcome, summary: r.summary, createdAt: r.createdAt.toISOString() });
