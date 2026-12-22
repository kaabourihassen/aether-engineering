import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { and, desc, eq, inArray, isNull, ne, notInArray, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service.js';
import { ProblemException, problems } from '../common/problem.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import { approvals, githubInstallations, qaReports, reviews, prCheckSuites, prCommits, pullRequests, repositories, type PullRequestRow, type PullRequestState, type TaskRow, type TaskStatus, tasks } from '../database/schema.js';
import { WorkflowHooks } from '../workflow/policy-hooks.js';
import { REVIEWED, TERMINAL } from '../workflow/task-state-machine.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import { newId } from '../common/ids.js';
import { GithubApp } from './github-app.js';
import { GithubError } from './github.client.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { GithubSyncQueue } from './github-sync.queue.js';
import { GITHUB_SYNC } from './pull-requests.service.js';

/** The fields of GitHub's pull request object the sync reads. */
interface GithubPull {
  state: 'open' | 'closed';
  merged: boolean;
  merge_commit_sha: string | null;
  merged_by?: { login: string } | null;
  head: { sha: string };
  draft?: boolean;
  updated_at?: string;
}
interface GithubCheckSuites {
  check_suites: { id: number; head_sha: string; status: string; conclusion: string | null; app?: { slug?: string } | null }[];
}

export function snapshotOf(p: GithubPull, closedBy: string | null = null): PrSnapshot {
  return {
    state: p.state, merged: p.merged, mergedSha: p.merged ? p.merge_commit_sha : null, mergedBy: p.merged_by?.login ?? null,
    headSha: p.head.sha, draft: p.draft ?? false, closedBy: closedBy ?? p.merged_by?.login ?? null, githubUpdatedAt: p.updated_at ?? null,
  };
}

/** IN-83: what GitHub says about a pull request, from a poll or a webhook payload. */
export interface PrSnapshot {
  state: 'open' | 'closed';
  merged: boolean;
  /** GitHub's `merge_commit_sha`. */
  mergedSha: string | null;
  mergedBy: string | null;
  headSha: string;
  draft: boolean;
  closedBy: string | null;
  /** GitHub's `updated_at`: a snapshot older than the stored one is ignored. */
  githubUpdatedAt: string | null;
}

/** Tasks a repository event no longer blocks: finished, already stopped, or merged (T19 follows). */
const SETTLED: TaskStatus[] = [...TERMINAL, 'BLOCKED', 'FAILED', 'MERGED'];

/**
 * IN-83: the single place a GitHub view of a pull request lands. It updates the row, records a head the platform did
 * not push, and moves the task: T20 when reviewed work went stale, T17 → T19 for an approved merge, T21 for a merge
 * without the platform's approval (invariant 3: never MERGED) or a close.
 */
@Injectable()
export class PullRequestSyncService implements OnModuleInit {
  private readonly logger = new Logger(PullRequestSyncService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly workflow: WorkflowService,
    private readonly audit: AuditService,
    private readonly hooks: WorkflowHooks,
    private readonly github: GithubApp,
    private readonly queue: GithubSyncQueue,
    private readonly outbox: OutboxService,
  ) {}

  onModuleInit(): void {
    this.hooks.onEffect('reviews.supersede', (p) => this.supersede(String(p.taskId)));
    this.hooks.onTaskTransitioned((tx, task, from) => (from === 'BLOCKED' ? this.afterUnblock(tx, task) : Promise.resolve()));
  }

  /**
   * Final review I2/I3: what happened on GitHub while a task was blocked counts once it is unblocked. A reviewed task
   * whose PR head moved goes back to review (T20); a task awaiting the merge whose PR was merged reacts to it.
   */
  private async afterUnblock(tx: Tx, task: TaskRow): Promise<void> {
    const [pr] = await tx
      .select()
      .from(pullRequests)
      .where(and(eq(pullRequests.taskId, task.id), inArray(pullRequests.state, ['open', 'merged'])))
      .orderBy(desc(pullRequests.createdAt))
      .limit(1);
    if (!pr) return;
    if (pr.state === 'merged' && task.status === 'AWAITING_HUMAN_APPROVAL') {
      const s: PrSnapshot = {
        state: 'closed', merged: true, mergedSha: pr.mergedSha, mergedBy: pr.mergedByLogin, headSha: pr.headSha, draft: pr.draft, closedBy: pr.mergedByLogin, githubUpdatedAt: null,
      };
      return this.onMerged(tx, task, pr, s, false);
    }
    if (pr.state === 'open' && REVIEWED.includes(task.status)) await this.stale(tx, task);
  }

  async apply(pullRequestId: string, s: PrSnapshot): Promise<'unchanged' | 'updated'> {
    return this.db.transaction(async (tx) => {
      const [pr] = await tx.select().from(pullRequests).where(eq(pullRequests.id, pullRequestId)).for('update');
      if (!pr) throw problems.notFound('Pull request');
      const seenAt = s.githubUpdatedAt ? new Date(s.githubUpdatedAt) : null;
      if (seenAt && pr.githubUpdatedAt && seenAt < pr.githubUpdatedAt) return 'unchanged';
      const state: PullRequestState = s.merged ? 'merged' : s.state;
      const headChanged = s.headSha !== pr.headSha;
      const stateChanged = state !== pr.state;
      const changed = headChanged || stateChanged || s.draft !== pr.draft;
      const now = new Date();
      await tx
        .update(pullRequests)
        .set({
          lastSyncedAt: now,
          ...(seenAt ? { githubUpdatedAt: seenAt } : {}),
          ...(changed
            ? {
                headSha: s.headSha, state, draft: s.draft, updatedAt: now,
                ...(s.merged ? { mergedSha: s.mergedSha, mergedByLogin: s.mergedBy, mergedAt: pr.mergedAt ?? now } : {}),
              }
            : {}),
        })
        .where(eq(pullRequests.id, pr.id));
      if (!changed) return 'unchanged';

      if (headChanged) await this.recordHead(tx, pr, s.headSha);
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, pr.taskId)).for('update');
      if (!task) return 'updated';
      if (SETTLED.includes(task.status)) {
        // Final review I3: a merge that bypassed the approval is audited whatever the task's state.
        if (state === 'merged' && stateChanged && task.status !== 'MERGED' && task.status !== 'DONE') await this.auditUnapproved(tx, task, pr, s);
        return 'updated';
      }
      if (state === 'merged' && stateChanged) await this.onMerged(tx, task, pr, s);
      else if (state === 'closed' && stateChanged) await this.block(tx, task, `PR_CLOSED: closed on GitHub by ${s.closedBy ?? 'someone'}`);
      else if (headChanged && REVIEWED.includes(task.status)) await this.stale(tx, task);
      // IN-88 (doc 05 §4 pr.synchronized): a review in progress or due is for the new head.
      else if (headChanged && (task.status === 'PR_OPEN' || task.status === 'IN_REVIEW')) {
        // After the commit (final review C1): the quality module's effect queues the review job.
        await this.outbox.enqueue(tx, { type: 'quality.review', destination: 'workflow:quality.review', payload: { taskId: task.id } });
      }
      return 'updated';
    });
  }

  /** Open pull requests on enabled repositories of live installations: what the poller syncs (IN-84). */
  async pollable(): Promise<string[]> {
    const rows = await this.db
      .select({ id: pullRequests.id })
      .from(pullRequests)
      .innerJoin(repositories, eq(repositories.id, pullRequests.repositoryId))
      .innerJoin(githubInstallations, eq(githubInstallations.id, repositories.installationId))
      .where(and(eq(pullRequests.state, 'open'), eq(repositories.enabled, true), isNull(githubInstallations.suspendedAt), isNull(githubInstallations.deletedAt)));
    return rows.map((r) => r.id);
  }

  /**
   * IN-84: one conditional GET of the pull request (its ETag; a 304 only stamps `last_synced_at`), then of its head's
   * check suites. A 404 (the PR or the repository is gone for the App) closes the row and blocks the task.
   */
  async poll(pullRequestId: string): Promise<void> {
    const [row] = await this.db
      .select({ pr: pullRequests, full: repositories.fullName, repoId: repositories.githubRepoId, installationId: githubInstallations.installationId })
      .from(pullRequests)
      .innerJoin(repositories, eq(repositories.id, pullRequests.repositoryId))
      .innerJoin(githubInstallations, eq(githubInstallations.id, repositories.installationId))
      .where(eq(pullRequests.id, pullRequestId));
    if (!row || row.pr.state !== 'open' || row.repoId === null) return;
    const { client, broker } = this.github.require();
    let auth;
    let res;
    try {
      // Final review I4: a repository the App lost refuses the token itself (422) or the read (403/404).
      const token = await broker.token({ installationId: row.installationId, repositoryIds: [row.repoId], permissions: { pull_requests: 'read', checks: 'read' } });
      auth = { auth: { token }, installationId: row.installationId };
      res = await client.request<GithubPull>('GET', `/repos/${row.full}/pulls/${row.pr.number}`, { ...auth, ...(row.pr.etag ? { etag: row.pr.etag } : {}) });
    } catch (err) {
      if (err instanceof GithubError && [403, 404, 422].includes(err.status) && err.code !== 'RATE_LIMITED') return this.gone(row.pr, `${row.full}#${row.pr.number}`);
      throw err;
    }
    let head = row.pr.headSha;
    if (res.status === 304) {
      await this.db.update(pullRequests).set({ lastSyncedAt: new Date() }).where(eq(pullRequests.id, row.pr.id));
    } else {
      await this.apply(row.pr.id, snapshotOf(res.data));
      await this.db.update(pullRequests).set({ etag: res.etag ?? null }).where(eq(pullRequests.id, row.pr.id));
      head = res.data.head.sha;
    }
    const sameHead = head === row.pr.headSha;
    let checks;
    try {
      checks = await client.request<GithubCheckSuites>('GET', `/repos/${row.full}/commits/${head}/check-suites`, {
        ...auth, ...(sameHead && row.pr.checksEtag ? { etag: row.pr.checksEtag } : {}),
      });
    } catch (err) {
      if (err instanceof GithubError && err.status === 404) return; // the head is gone (force-pushed away): the next poll
      throw err;
    }
    if (checks.status === 304) return;
    await this.recordChecks(row.pr.id, checks.data.check_suites);
    await this.db.update(pullRequests).set({ checksEtag: checks.etag ?? null }).where(eq(pullRequests.id, row.pr.id));
  }

  /** IN-85: upserts GitHub check suites seen on a pull request's head. */
  async recordChecks(pullRequestId: string, suites: GithubCheckSuites['check_suites']): Promise<void> {
    for (const s of suites) {
      await this.db
        .insert(prCheckSuites)
        .values({ id: newId(), pullRequestId, headSha: s.head_sha, githubSuiteId: s.id, appSlug: s.app?.slug ?? 'unknown', status: s.status, conclusion: s.conclusion })
        .onConflictDoUpdate({
          target: [prCheckSuites.pullRequestId, prCheckSuites.githubSuiteId],
          set: { headSha: s.head_sha, status: s.status, conclusion: s.conclusion, updatedAt: sql`now()` },
        });
    }
  }

  private async gone(pr: PullRequestRow, name: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [current] = await tx.select({ state: pullRequests.state }).from(pullRequests).where(eq(pullRequests.id, pr.id)).for('update');
      if (current?.state !== 'open') return;
      await tx.update(pullRequests).set({ state: 'closed', lastSyncedAt: new Date(), updatedAt: new Date() }).where(eq(pullRequests.id, pr.id));
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, pr.taskId)).for('update');
      if (task && !SETTLED.includes(task.status)) await this.block(tx, task, `PR_GONE: ${name} is no longer visible to the App`);
    });
  }

  /** Blocks every unsettled task of the repositories (access removed, installation suspended); returns how many. */
  async blockTasksOfRepositories(repositoryIds: string[], reason: string): Promise<number> {
    if (!repositoryIds.length) return 0;
    const ids = await this.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(inArray(tasks.repositoryId, repositoryIds), notInArray(tasks.status, SETTLED)));
    let blocked = 0;
    for (const { id } of ids) {
      const done = await this.db.transaction(async (tx) => {
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, id)).for('update');
        if (!task || SETTLED.includes(task.status)) return false;
        await this.block(tx, task, reason);
        return true;
      });
      if (done) blocked++;
    }
    return blocked;
  }

  /** T20's effect: merge approvals bound to another SHA than the pull request's head no longer count. */
  private async supersede(taskId: string): Promise<void> {
    const [pr] = await this.db
      .select({ headSha: pullRequests.headSha })
      .from(pullRequests)
      .where(and(eq(pullRequests.taskId, taskId), eq(pullRequests.state, 'open')))
      .orderBy(desc(pullRequests.createdAt))
      .limit(1);
    if (!pr) return;
    await this.db
      .update(approvals)
      .set({ status: 'superseded' })
      .where(and(
        eq(approvals.subjectType, 'task'), eq(approvals.subjectId, taskId), eq(approvals.kind, 'merge'),
        inArray(approvals.status, ['pending', 'approved']), ne(approvals.boundSha, pr.headSha),
      ));
    // IN-87: reviews of another head no longer count; IN-88: the new head gets its review.
    const prIds = this.db.select({ id: pullRequests.id }).from(pullRequests).where(eq(pullRequests.taskId, taskId));
    await this.db.update(reviews).set({ stale: true }).where(and(inArray(reviews.pullRequestId, prIds), eq(reviews.stale, false), ne(reviews.headSha, pr.headSha)));
    // IN-94: so do QA reports.
    await this.db.update(qaReports).set({ stale: true }).where(and(eq(qaReports.taskId, taskId), eq(qaReports.stale, false), ne(qaReports.headSha, pr.headSha)));
    await this.queue.add({ kind: 'review', taskId });
  }

  private async recordHead(tx: Tx, pr: PullRequestRow, sha: string): Promise<void> {
    const inserted = await tx
      .insert(prCommits)
      .values({ pullRequestId: pr.id, sha, runId: null, pushedAt: new Date() })
      .onConflictDoNothing()
      .returning({ sha: prCommits.sha });
    if (!inserted.length) return; // the platform pushed it (M4b records its pushes)
    const [task] = await tx.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, pr.taskId));
    await this.audit.append(tx, {
      actor: GITHUB_SYNC, action: 'github.external_push', projectId: task?.projectId ?? null, subject: { type: 'task', id: pr.taskId },
      data: { pullRequestId: pr.id, sha },
    });
  }

  private async auditUnapproved(tx: Tx, task: TaskRow, pr: PullRequestRow, s: PrSnapshot): Promise<void> {
    this.logger.warn(`task ${task.id}: pull request ${pr.id} merged on GitHub without the platform's approval`);
    await this.audit.append(tx, {
      actor: GITHUB_SYNC, action: 'merge.unapproved_by_platform', projectId: task.projectId, subject: { type: 'task', id: task.id },
      data: { pullRequestId: pr.id, mergedSha: s.mergedSha, headSha: s.headSha, mergedBy: s.mergedBy },
    });
  }

  private async onMerged(tx: Tx, task: TaskRow, pr: PullRequestRow, s: PrSnapshot, audit = true): Promise<void> {
    let refused: string | undefined;
    if (task.status === 'AWAITING_HUMAN_APPROVAL') {
      const [approval] = await tx
        .select({ id: approvals.id })
        .from(approvals)
        .where(and(eq(approvals.subjectType, 'task'), eq(approvals.subjectId, task.id), eq(approvals.kind, 'merge'), eq(approvals.status, 'approved')))
        .orderBy(desc(approvals.createdAt))
        .limit(1);
      let merged: TaskRow | undefined;
      try {
        // Each transition runs in a savepoint: a refusal leaves the outer transaction usable.
        merged = (await this.workflow.transition({ taskId: task.id, to: 'MERGED', actor: GITHUB_SYNC, expectedVersion: task.version, approvalId: approval?.id }, tx)).task;
      } catch (err) {
        if (!(err instanceof ProblemException) || err.getStatus() !== 409) throw err;
        refused = err.detail;
      }
      if (merged) {
        // M5d: the task is MERGED either way; a refused T19 leaves it there for a later check, it never blocks it.
        try {
          await this.workflow.transition({ taskId: task.id, to: 'DONE', actor: GITHUB_SYNC, expectedVersion: merged.version }, tx);
        } catch (err) {
          if (!(err instanceof ProblemException) || err.getStatus() !== 409) throw err;
          this.logger.warn(`task ${task.id}: merged, T19 refused: ${err.detail ?? err.code}`);
        }
        return;
      }
    }
    const login = s.mergedBy ?? 'someone';
    if (audit) await this.auditUnapproved(tx, task, pr, s);
    await this.block(tx, task, `MERGED_WITHOUT_AETHER_APPROVAL: merged on GitHub by ${login} at ${s.headSha.slice(0, 7)}${refused ? ` (${refused})` : ''}`);
  }

  private async stale(tx: Tx, task: TaskRow): Promise<void> {
    try {
      await this.workflow.transition({ taskId: task.id, to: 'IN_REVIEW', actor: GITHUB_SYNC, expectedVersion: task.version }, tx);
    } catch (err) {
      if (!(err instanceof ProblemException) || err.getStatus() !== 409) throw err;
      // No review, QA or approval is bound to an older SHA yet (their records arrive in M5): nothing went stale.
      this.logger.log(`task ${task.id}: new pull request head, T20 refused: ${err.detail ?? err.code}`);
    }
  }

  private async block(tx: Tx, task: TaskRow, reason: string): Promise<void> {
    this.logger.warn(`task ${task.id} blocked: ${reason}`);
    await this.workflow.transition({ taskId: task.id, to: 'BLOCKED', actor: GITHUB_SYNC, expectedVersion: task.version, reason: reason.slice(0, 1000) }, tx);
  }
}
