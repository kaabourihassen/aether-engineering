import { assertContract, type AgentRunResult, ContractViolationError, type ReviewReport } from '@aether/contracts';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleInit } from '@nestjs/common';
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { ProblemException } from '../common/problem.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import {
  acceptanceCriteria, type AgentRunRow, agentRuns, agents, projects, pullRequests, type PullRequestRow, repositories, reviewFindings, reviews, securityFindings, type TaskRow, tasks, workspaces,
  testRuns,
} from '../database/schema.js';
import { GithubSyncQueue } from '../github/github-sync.queue.js';
import { GithubSyncWorker } from '../github/github-sync.worker.js';
import { PullRequestReviewsService } from '../github/pull-request-reviews.service.js';
import { PullRequestsService } from '../github/pull-requests.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { approvedArchitectureDecisions, productOwnerNotes } from '../tasks/po-notes.js';
import { countRuns, UNFINISHED_RUN } from '../planning/plan-runs.service.js';
import { RunsService } from '../runs/runs.service.js';
import { type RunError, WorkflowHooks } from '../workflow/policy-hooks.js';
import { MAX_COMMENT_ROUNDS } from '../workflow/task-state-machine.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import { renderReview, renderSecurity } from './review-comment.js';
import { PR_BODY_MAX } from './qa.policy.js';
import { ReviewGate } from './review-gate.js';
import { SECURITY_PURPOSE, SecurityPolicy } from './security.policy.js';
import { insertReview, latestReview } from './reviews.repo.js';

export const QUALITY_ACTOR: Actor = { type: 'system', component: 'quality' };
const PURPOSE = 'review';
const REVIEWER = 'code-reviewer';
/** IN-88: the diff in a review run's input is cut here (the rest is read with ws.read). */
export const REVIEW_DIFF_LIMIT = 200_000;
const REVIEWABLE: readonly string[] = ['PR_OPEN', 'IN_REVIEW'];
/** Outbox effects for jobs decided inside a transaction (final review C1). */
export const REVIEW_EFFECT = 'quality.review';
export const POST_EFFECT = 'quality.review_post';
const MESSAGE_MAX = 4000;
const clip = (m: string) => m.slice(0, MESSAGE_MAX);
const blocked = (code: string, message: string): { error: RunError } => ({ error: { class: 'AGENT_BLOCKED', code, message: clip(message) } });

/**
 * M5a Code Reviewer runs (IN-88, IN-89; doc 05 §4 pr.opened/pr.synchronized, §5.7; doc 12 T6–T9, T21):
 * - a `review` github-sync job creates one run per task and PR head (T6's runs.review, a new head, T20);
 * - T7 when the run is claimed;
 * - on success the ReviewReport is checked (contract, head, CRITICAL ⇒ no approval), recorded, and moves the task:
 *   APPROVED* → T8, CHANGES_REQUESTED → T9, REJECTED → T21; a review of a head the PR no longer has is kept stale
 *   and the new head gets its own review;
 * - any other final outcome blocks the task.
 */
@Injectable()
export class ReviewPolicy implements OnModuleInit, OnApplicationBootstrap {
  private readonly logger = new Logger(ReviewPolicy.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly hooks: WorkflowHooks,
    private readonly runs: RunsService,
    private readonly workflow: WorkflowService,
    private readonly prs: PullRequestsService,
    private readonly queue: GithubSyncQueue,
    private readonly worker: GithubSyncWorker,
    private readonly reviews: PullRequestReviewsService,
    private readonly outbox: OutboxService,
    private readonly gate: ReviewGate,
    private readonly security: SecurityPolicy,
  ) {}

  onModuleInit(): void {
    this.hooks.onEffect('runs.review', (p) => this.queue.add({ kind: 'review', taskId: String(p.taskId) }));
    this.hooks.onEffect('workflow.changes_requested', (p) => this.returnToDeveloper(String(p.taskId)));
    // Final review C1: jobs decided inside a transaction leave through the outbox, so they run after it commits.
    this.hooks.onEffect(REVIEW_EFFECT, (p) => this.queue.add({ kind: 'review', taskId: String(p.taskId) }));
    this.hooks.onEffect(POST_EFFECT, (p) => this.queue.add({ kind: 'review-post', reviewId: String(p.reviewId) }));
    this.worker.handle('review', (job) => this.startReview(job.taskId));
    this.worker.handle('review-post', (job) => this.postReview(job.reviewId));
    // M5c (IN-104): a task restored into review (T22) asks for whichever of its runs the head still needs.
    this.hooks.onTaskTransitioned(async (tx, task, from) => {
      if (from === 'BLOCKED' && REVIEWABLE.includes(task.status)) {
        await this.outbox.enqueue(tx, { type: REVIEW_EFFECT, destination: `workflow:${REVIEW_EFFECT}`, payload: { taskId: task.id } });
      }
      // IN-144: the PO lifting an escalation (T22 back to CHANGES_REQUESTED, review cycles reset) sends the changes
      // back to the developer, as T9 would have (T11).
      if (from === 'BLOCKED' && task.status === 'CHANGES_REQUESTED') {
        await this.outbox.enqueue(tx, { type: 'workflow.changes_requested', destination: 'workflow:workflow.changes_requested', payload: { taskId: task.id } });
      }
    });
    this.hooks.onRunClaimed((tx, run) => this.onClaimed(tx, run));
    this.hooks.onRunCompleting((tx, run, result) => this.onCompleting(tx, run, result));
    this.hooks.onRunCompleted((tx, run) => this.onCompleted(tx, run));
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!this.config.BACKGROUND_JOBS) return;
    try {
      await this.catchUp();
    } catch (err) {
      this.logger.warn(`review catch-up failed: ${(err as Error).message}`);
    }
  }

  /** IN-144: every task waiting at PR_OPEN gets a review job (one stuck before this release, say); the job is a no-op when nothing is due. */
  async catchUp(): Promise<void> {
    const rows = await this.db.select({ id: tasks.id }).from(tasks).where(eq(tasks.status, 'PR_OPEN'));
    for (const r of rows) await this.queue.add({ kind: 'review', taskId: r.id });
  }

  /**
   * The `review` job: for the PR's current head, the code review run unless one is running or a code review of the
   * head exists, and (M5c IN-103) the security run when the diff is security-sensitive, unless one is running or a
   * security review of the head exists. Returns the code review run, if one was made.
   */
  async startReview(taskId: string): Promise<AgentRunRow | null> {
    const before = await this.reviewable(this.db, taskId);
    if (!before) {
      await this.settleReviewed(taskId);
      return null;
    }
    const { diff, truncated } = await this.prs.diff(before.pr.id); // outside any transaction (IN-82)
    const created = await this.db.transaction(async (tx) => {
      const now = await this.reviewable(tx, taskId, true);
      if (!now) return null;
      // Final review I1: the job for the new head has this job's id and is a no-op while this one runs, so fail
      // and let the queue retry this one on the new head.
      if (now.pr.headSha !== before.pr.headSha) throw new Error(`pull request head moved to ${now.pr.headSha} during the diff fetch`);
      const cut = diff.length > REVIEW_DIFF_LIMIT;
      const base = await this.input(tx, now.task, now.pr);
      const shown = cut ? diff.slice(0, REVIEW_DIFF_LIMIT) : diff;
      const security = await this.security.classify(tx, now.task, now.pr, shown, truncated || cut, now.security, base);
      if (security.blocked || !now.code) return null;
      // IN-100: one key per attempt, so a run that failed on this head does not stand in for a new one.
      const n = await countRuns(tx, `${PURPOSE}:${taskId}:${now.pr.headSha}`);
      return this.runs.createForWorkflow(
        tx,
        {
          agentKey: REVIEWER, purpose: PURPOSE, projectId: now.task.projectId, taskId, idempotencyKey: `${PURPOSE}:${taskId}:${now.pr.headSha}:${n + 1}`,
          input: { ...base, diff: shown, diffTruncated: truncated || cut },
        },
        QUALITY_ACTOR,
      );
    });
    if (!created) await this.settleReviewed(taskId); // e.g. only a security run was needed, or none at all
    return created;
  }

  /**
   * IN-144: a developer who answers a comment round without a new commit comes back to PR_OPEN on a head whose reviews
   * exist, so no review run starts and nothing claims one (T7). Those reviews stand: T7, then the gate settles them as
   * it would have (T9C again while comment rounds are left, then T8).
   */
  private async settleReviewed(taskId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update');
      if (task?.status !== 'PR_OPEN') return;
      const [pr] = await tx.select().from(pullRequests).where(eq(pullRequests.taskId, taskId)).orderBy(desc(pullRequests.createdAt)).limit(1);
      if (pr?.state !== 'open') return;
      const code = await latestReview(tx, taskId, 'code');
      if (!code || code.headSha !== pr.headSha || code.outcome === 'REJECTED') return;
      const [running] = await tx
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(and(eq(agentRuns.taskId, taskId), inArray(agentRuns.purpose, [PURPOSE, SECURITY_PURPOSE]), inArray(agentRuns.status, [...UNFINISHED_RUN])))
        .limit(1);
      if (running) return; // its claim or completion moves the task
      await this.workflow.transition({ taskId, to: 'IN_REVIEW', actor: QUALITY_ACTOR, expectedVersion: task.version, reason: `review ${code.id} of head ${pr.headSha} stands` }, tx);
      // IN-153 (LW-58, 2026-12-29): an unchanged head after a comment round is the developer's answer to those
      // comments; asking again would only repeat it. The rounds end, and the comments go on to QA and the PO.
      if (task.commentRounds > 0 && task.commentRounds < MAX_COMMENT_ROUNDS) {
        await tx.update(tasks).set({ commentRounds: MAX_COMMENT_ROUNDS }).where(eq(tasks.id, taskId));
      }
      await this.gate.settle(tx, taskId, QUALITY_ACTOR, `review ${code.id}`);
    });
  }

  /**
   * IN-90 (doc 12 T11): changes go back to the developer; DevelopmentPolicy starts the same author's run on
   * IN_PROGRESS, with the review in its input. The state machine turns T11 into BLOCKED(ESCALATED) at MAX_CYCLES.
   */
  async returnToDeveloper(taskId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update');
      if (task?.status !== 'CHANGES_REQUESTED') return; // a replayed effect, or someone already moved it
      await this.workflow.transition({ taskId, to: 'IN_PROGRESS', actor: QUALITY_ACTOR, expectedVersion: task.version, reason: 'changes requested by review' }, tx);
    });
  }

  /** The `review-post` job (IN-91). */
  async postReview(reviewId: string): Promise<void> {
    const [review] = await this.db.select().from(reviews).where(eq(reviews.id, reviewId));
    if (!review || review.stale || review.githubReviewId !== null) return;
    let rendered: ReturnType<typeof renderReview>;
    let blocking: boolean;
    if (review.kind === 'security') {
      // IN-106: a security review is posted from its stored findings; BLOCK requests changes.
      const findings = await this.db.select().from(securityFindings).where(eq(securityFindings.reviewId, reviewId));
      rendered = renderSecurity(review, findings);
      blocking = review.outcome === 'BLOCK';
    } else {
      const findings = await this.db.select().from(reviewFindings).where(eq(reviewFindings.reviewId, reviewId));
      rendered = renderReview(review, findings);
      blocking = review.outcome === 'CHANGES_REQUESTED' || review.outcome === 'REJECTED' || findings.some((f) => f.blocking);
    }
    const { body, comments } = rendered;
    const post = (inline: typeof comments) => this.reviews.post(review.pullRequestId, { headSha: review.headSha, blocking, body, comments: inline });
    let githubId: number;
    try {
      try {
        githubId = await post(comments);
      } catch (e) {
        // GitHub refuses the whole review when one line is outside the diff (422); the body has every finding.
        if (!comments.length || !(e instanceof ProblemException) || e.getStatus() === 409) throw e;
        this.logger.warn(`review ${reviewId}: GitHub refused the inline comments (${e.detail ?? e.message}); posting without them`);
        githubId = await post([]);
      }
    } catch (e) {
      if (e instanceof ProblemException && e.code === 'STALE_HEAD') return; // the PR moved on; its own review follows
      throw e;
    }
    await this.db.update(reviews).set({ githubReviewId: githubId }).where(eq(reviews.id, reviewId));
  }

  private async reviewable(db: Db | Tx, taskId: string, lock = false): Promise<{ task: TaskRow; pr: PullRequestRow; code: boolean; security: boolean } | null> {
    const q = db.select().from(tasks).where(eq(tasks.id, taskId));
    const [task] = lock ? await q.for('update') : await q;
    if (!task || !REVIEWABLE.includes(task.status)) return null;
    const [pr] = await db.select().from(pullRequests).where(eq(pullRequests.taskId, taskId)).orderBy(desc(pullRequests.createdAt)).limit(1);
    if (pr?.state !== 'open') return null;
    const [running] = await db
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(eq(agentRuns.taskId, taskId), eq(agentRuns.purpose, PURPOSE), inArray(agentRuns.status, [...UNFINISHED_RUN])))
      .limit(1);
    // Final review I-2: a REJECTED code review blocked the task (T21); a task restored into review needs a new one.
    const done = async (kind: 'code' | 'security') =>
      (await db
        .select({ id: reviews.id })
        .from(reviews)
        .where(and(
          eq(reviews.pullRequestId, pr.id), eq(reviews.kind, kind), eq(reviews.headSha, pr.headSha), eq(reviews.stale, false),
          ...(kind === 'code' ? [ne(reviews.outcome, 'REJECTED')] : []),
        ))
        .limit(1)).length > 0;
    const [securityRunning] = await db
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(
        eq(agentRuns.taskId, taskId), eq(agentRuns.purpose, SECURITY_PURPOSE), inArray(agentRuns.status, [...UNFINISHED_RUN]),
        sql`${agentRuns.input}->'pullRequest'->>'headSha' = ${pr.headSha}`,
      ))
      .limit(1);
    const code = !running && !(await done('code'));
    const security = !securityRunning && !(await done('security'));
    return code || security ? { task, pr, code, security } : null;
  }

  private async input(tx: Tx, task: TaskRow, pr: PullRequestRow): Promise<Record<string, unknown>> {
    const [repo] = await tx
      .select({ fullName: repositories.fullName, defaultBranch: repositories.defaultBranch, profile: repositories.executionProfile })
      .from(repositories)
      .where(eq(repositories.id, pr.repositoryId));
    // IN-92: the reviewer reads the developer's worktree (ws.read only); its token names the same workspace (IN-48).
    const [ws] = await tx
      .select({ id: workspaces.id, branch: workspaces.branch })
      .from(workspaces)
      .where(and(eq(workspaces.taskId, task.id), eq(workspaces.mode, 'write'), inArray(workspaces.status, ['READY', 'IN_USE'])))
      .limit(1);
    const [project] = await tx.select({ name: projects.name, key: projects.key }).from(projects).where(eq(projects.id, task.projectId));
    const criteria = await tx
      .select({ id: acceptanceCriteria.id, ref: acceptanceCriteria.ref, text: acceptanceCriteria.text })
      .from(acceptanceCriteria)
      .where(eq(acceptanceCriteria.taskId, task.id))
      .orderBy(asc(acceptanceCriteria.position));
    const [impl] = await tx
      .select({ output: agentRuns.output })
      .from(agentRuns)
      .where(and(eq(agentRuns.taskId, task.id), eq(agentRuns.purpose, 'implementation'), eq(agentRuns.status, 'SUCCEEDED')))
      .orderBy(desc(agentRuns.finishedAt))
      .limit(1);
    return {
      context: {
        project: { name: project!.name, key: project!.key },
        task: { key: task.key, title: task.title },
        repository: { full_name: repo!.fullName },
        pr: { number: pr.number, head_sha: pr.headSha },
      },
      taskId: task.id,
      title: task.title,
      description: task.description ?? '',
      // IN-155: the description the platform wrote, which the review may judge (it lists the signed suite results).
      pullRequest: { id: pr.id, number: pr.number, headSha: pr.headSha, url: pr.url, ...(pr.body ? { body: pr.body.slice(0, PR_BODY_MAX) } : {}) },
      criteria,
      // Doc 05 §5.7: the developer's report is context, never evidence.
      developerReport: { unverifiedClaim: true, report: impl?.output ?? null },
      // IN-137: what the executor recorded and signed on this head: the reviewer may rely on it (unlike the report).
      evidence: {
        note: 'executor-signed test runs on the PR head; freshInstall: the gitignored files were removed and `install` (the profile install) ran first',
        // IN-144: so a reviewer can see what a freshInstall run proves (an `npm ci` that succeeded, say).
        install: (repo!.profile as { install?: unknown } | null)?.install ?? null,
        testRuns: ws ? await this.headTestRuns(tx, ws.id, pr.headSha) : [] },
      // IN-137: the Product Owner's decisions on the task.
      productOwnerNotes: await productOwnerNotes(tx, task.id),
      // IN-161: the ADRs in force, so a review can check the work against the decisions, which are not in the repository.
      approvedArchitectureDecisions: await approvedArchitectureDecisions(tx, task.projectId),
      ...(ws ? { workspace: { id: ws.id, branch: ws.branch, baseRef: repo!.defaultBranch } } : {}),
    };
  }

  private async headTestRuns(tx: Tx, workspaceId: string, headSha: string): Promise<Record<string, unknown>[]> {
    const rows = await tx
      .select()
      .from(testRuns)
      .where(and(eq(testRuns.workspaceId, workspaceId), eq(testRuns.headSha, headSha)))
      .orderBy(desc(testRuns.startedAt))
      .limit(20);
    return rows.map((r) => ({
      testRunId: r.id, suite: r.suite, argv: r.argv, headSha: r.headSha, exitCode: r.exitCode, timedOut: r.timedOut, dirty: r.dirty,
      scriptsChanged: r.scriptsChanged, freshInstall: r.freshInstall, scriptsCreated: (r.record as { scriptsCreated?: unknown }).scriptsCreated === true,
      startedAt: r.startedAt.toISOString(),
    }));
  }

  private async onClaimed(tx: Tx, run: AgentRunRow): Promise<void> {
    if (run.purpose !== PURPOSE || !run.taskId) return;
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, run.taskId)).for('update');
    if (task?.status !== 'PR_OPEN') return;
    await this.workflow.transition({ taskId: task.id, to: 'IN_REVIEW', actor: QUALITY_ACTOR, expectedVersion: task.version, reason: `review run ${run.id} claimed` }, tx);
  }

  private async onCompleting(tx: Tx, run: AgentRunRow, result: AgentRunResult): Promise<{ error?: RunError } | void> {
    if (run.purpose !== PURPOSE || !run.taskId) return;
    let report: ReviewReport;
    try {
      assertContract('ReviewReport', result.output);
      report = result.output as unknown as ReviewReport;
    } catch (e) {
      if (e instanceof ContractViolationError) return { error: { class: 'OUTPUT_SCHEMA_VIOLATION', code: 'REPORT_INVALID', message: clip(e.message) } };
      throw e;
    }
    const pinned = (run.input as { pullRequest?: { id?: string; headSha?: string } }).pullRequest;
    if (!pinned?.id || report.headSha !== pinned.headSha || report.pullRequestId !== pinned.id) {
      return blocked('REVIEW_HEAD_MISMATCH', `the review is of ${report.pullRequestId}@${report.headSha}, the run was for ${pinned?.id}@${pinned?.headSha}`);
    }
    const approves = report.outcome === 'APPROVED' || report.outcome === 'APPROVED_WITH_COMMENTS';
    const blocker = report.findings.find((f) => f.severity === 'CRITICAL' || f.blocking);
    if (approves && blocker) {
      // Doc 05 §5.7: "any CRITICAL finding forces CHANGES_REQUESTED or REJECTED".
      return blocked('REVIEW_INCONSISTENT', `${report.outcome} with the ${blocker.severity} blocking finding "${blocker.title}"`);
    }
    const [pr] = await tx.select().from(pullRequests).where(eq(pullRequests.id, pinned.id)).for('update');
    const [reviewer] = await tx.select({ id: agents.id }).from(agents).where(eq(agents.key, run.agentKey));
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, run.taskId)).for('update');
    // M5c: a task that has left review (blocked, cancelled) is not moved by a late review of it either.
    const stale = !pr || pr.state !== 'open' || pr.headSha !== report.headSha || !task || !REVIEWABLE.includes(task.status);
    const reviewId = await insertReview(tx, {
      pullRequestId: pinned.id, runId: run.id, reviewerAgentId: reviewer!.id, kind: 'code', headSha: report.headSha, outcome: report.outcome,
      summary: report.summary, report: report as unknown as Record<string, unknown>, stale, findings: report.findings,
    });
    if (stale) {
      this.logger.log(`review run ${run.id}: the pull request or task moved past ${report.headSha.slice(0, 7)}; the review is stale`);
      if (task && REVIEWABLE.includes(task.status)) {
        await this.outbox.enqueue(tx, { type: REVIEW_EFFECT, destination: `workflow:${REVIEW_EFFECT}`, payload: { taskId: run.taskId } });
      }
      return;
    }
    if (!task) return;
    const agentActor: Actor = { type: 'agent', agent: run.agentKey, runId: run.id };
    try {
      if (report.outcome === 'REJECTED') {
        await this.workflow.transition({ taskId: task.id, to: 'BLOCKED', actor: agentActor, expectedVersion: task.version, reason: clip(`REVIEW_REJECTED: ${report.summary}`).slice(0, 1000) }, tx);
      } else {
        // M5c (IN-105): T8 or T9 once the security review, when the head needs one, is in too.
        await this.gate.settle(tx, task.id, QUALITY_ACTOR, `review ${reviewId}`);
      }
    } catch (e) {
      // Final review I2: thrown, not returned, so the savepoint drops the review with the refused move.
      if (e instanceof ProblemException && e.getStatus() < 500) {
        throw new ProblemException(409, 'REVIEW_REFUSED', 'The review cannot move the task', clip(e.detail ?? e.message), { runErrorClass: 'AGENT_BLOCKED' });
      }
      throw e;
    }
    await this.outbox.enqueue(tx, { type: POST_EFFECT, destination: `workflow:${POST_EFFECT}`, payload: { reviewId } });
  }

  private async onCompleted(tx: Tx, run: AgentRunRow): Promise<void> {
    if (run.purpose !== PURPOSE || !run.taskId || run.status === 'SUCCEEDED') return;
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, run.taskId)).for('update');
    if (!task || !REVIEWABLE.includes(task.status)) return;
    const code = (run.error as { code?: string } | null)?.code ?? 'UNKNOWN';
    this.logger.warn(`review run ${run.id} ended ${run.status} (${code}): blocking task ${task.id}`);
    await this.workflow.transition({ taskId: task.id, to: 'BLOCKED', actor: QUALITY_ACTOR, expectedVersion: task.version, reason: `review run ${run.status}: ${code}` }, tx);
  }
}
