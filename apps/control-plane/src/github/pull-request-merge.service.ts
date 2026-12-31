import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleInit } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { AuditService } from '../audit/audit.service.js';
import { DB, type Db } from '../database/database.module.js';
import { approvals, githubInstallations, pullRequests, repositories, tasks, users } from '../database/schema.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { WorkflowHooks } from '../workflow/policy-hooks.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import { approvedWorkflowFiles } from './pull-requests.service.js';
import { WorkspacesService } from '../workspaces/workspaces.service.js';
import { GithubApp } from './github-app.js';
import { GithubError } from './github.client.js';
import { GithubSyncQueue } from './github-sync.queue.js';
import { GithubSyncWorker } from './github-sync.worker.js';

const EFFECT = 'github.pr.merge';
const ACTOR = { type: 'system' as const, component: 'github-merge' };

/**
 * IN-143 (PO request 2026-12-29: "after the approve it merges automatically"): once the PO approves a merge with a
 * fresh TOTP code, the GitHub integration (never an agent) merges the pull request at the approved SHA. GitHub refuses
 * if the head moved (`sha`), and the ruleset still applies: the App needs a bypass, or GitHub's own review, to pass it.
 * The sync job then sees the merge and the task moves on (T17, T19, dependents re-evaluated). A refusal is recorded
 * and the task keeps awaiting the merge, which the PO can still do on GitHub.
 */
@Injectable()
export class PullRequestMergeService implements OnModuleInit, OnApplicationBootstrap {
  private readonly logger = new Logger(PullRequestMergeService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly github: GithubApp,
    private readonly hooks: WorkflowHooks,
    private readonly outbox: OutboxService,
    private readonly queue: GithubSyncQueue,
    private readonly worker: GithubSyncWorker,
    private readonly audit: AuditService,
    private readonly workspaces: WorkspacesService,
    private readonly workflow: WorkflowService,
  ) {}

  onModuleInit(): void {
    this.hooks.onApprovalDecided(async (tx, a) => {
      if (a.kind !== 'merge' || a.status !== 'approved' || a.subjectType !== 'task') return;
      await this.outbox.enqueue(tx, { type: EFFECT, destination: `workflow:${EFFECT}`, payload: { approvalId: a.id } });
    });
    this.hooks.onEffect(EFFECT, (p) => this.queue.add({ kind: 'merge', approvalId: String(p.approvalId) }));
    this.worker.handle('merge', (job) => this.merge(job.approvalId));
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!this.config.BACKGROUND_JOBS) return;
    try {
      await this.catchUp();
    } catch (err) {
      this.logger.warn(`merge catch-up failed: ${(err as Error).message}`);
    }
  }

  /**
   * Approved merges whose task still awaits them get a merge job: approvals decided before this release (which left
   * the merge to the PO), or a job lost with the queue. `merge` re-checks everything, so a stale one does nothing.
   */
  async catchUp(): Promise<void> {
    const rows = await this.db
      .select({ id: approvals.id })
      .from(approvals)
      .innerJoin(tasks, eq(tasks.id, approvals.subjectId))
      .where(and(eq(approvals.kind, 'merge'), eq(approvals.status, 'approved'), eq(approvals.subjectType, 'task'), eq(tasks.status, 'AWAITING_HUMAN_APPROVAL')));
    for (const r of rows) await this.queue.add({ kind: 'merge', approvalId: r.id });
  }

  async merge(approvalId: string): Promise<void> {
    const [a] = await this.db
      .select({ a: approvals, role: users.role })
      .from(approvals)
      .leftJoin(users, eq(users.id, approvals.decidedBy))
      .where(eq(approvals.id, approvalId));
    // Only the PO's TOTP-verified approval merges (doc 10 §3); a withdrawn or superseded one never does.
    if (!a || a.a.kind !== 'merge' || a.a.status !== 'approved' || !a.a.mfaVerified || a.role !== 'owner' || !a.a.boundSha) return;
    const [task] = await this.db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, a.a.subjectId));
    if (task?.status !== 'AWAITING_HUMAN_APPROVAL') return;
    const [row] = await this.db
      .select({ pr: pullRequests, full: repositories.fullName, repoId: repositories.githubRepoId, installationId: githubInstallations.installationId })
      .from(pullRequests)
      .innerJoin(repositories, eq(repositories.id, pullRequests.repositoryId))
      .innerJoin(githubInstallations, eq(githubInstallations.id, repositories.installationId))
      .where(eq(pullRequests.taskId, a.a.subjectId))
      .orderBy(desc(pullRequests.createdAt))
      .limit(1);
    if (!row || row.repoId === null || !row.full || row.pr.state !== 'open' || row.pr.headSha !== a.a.boundSha) return; // T20 asks again
    const { client, broker } = this.github.require();
    try {
      // IN-163: GitHub merges a PR that changes workflows only with a token that may write them; the PO approved that change.
      const permissions: Record<string, 'write'> = { contents: 'write', pull_requests: 'write' };
      if (await approvedWorkflowFiles(this.db, a.a.subjectId)) permissions.workflows = 'write';
      const token = await broker.token({ installationId: row.installationId, repositoryIds: [row.repoId], permissions });
      // A merge commit keeps the approved commits themselves in the default branch's history.
      await client.request('PUT', `/repos/${row.full}/pulls/${row.pr.number}/merge`, {
        auth: { token }, installationId: row.installationId, body: { sha: a.a.boundSha, merge_method: 'merge' },
      });
    } catch (err) {
      // 405 (not mergeable: a ruleset, failing checks), 409 (the head moved), 422: GitHub's answer, not an outage.
      if (err instanceof GithubError && [403, 405, 409, 422].includes(err.status)) {
        this.logger.warn(`merge of ${row.full}#${row.pr.number} refused: ${err.message}`);
        await this.audit.record({
          actor: ACTOR, action: 'pull_request.merge_refused', projectId: a.a.projectId, subject: { type: 'pull_request', id: row.pr.id },
          data: { approvalId, sha: a.a.boundSha, status: err.status, detail: err.message },
        });
        if (err.status === 405 && /merge conflict/i.test(err.message)) await this.returnForConflicts(approvalId, a.a.subjectId);
        return;
      }
      throw err; // an outage: the job retries
    }
    await this.audit.record({
      actor: ACTOR, action: 'pull_request.merge_requested', projectId: a.a.projectId, subject: { type: 'pull_request', id: row.pr.id },
      data: { approvalId, sha: a.a.boundSha, method: 'merge' },
    });
    await this.queue.add({ kind: 'sync', pullRequestId: row.pr.id }); // the sync sees the merge: T17, T19
  }

  /**
   * IN-149: the approved head conflicts with the default branch (another task merged first). The platform merges the
   * default branch into the task branch, leaves the conflicts in the worktree, supersedes the approval (the head will
   * change) and sends the task back to its developer (T18M), who resolves them; review, QA and the PO follow again.
   */
  private async returnForConflicts(approvalId: string, taskId: string): Promise<void> {
    const update = await this.workspaces.updateFromBase(taskId, ACTOR, { keepConflicts: true });
    if (!update || (!update.updated && !update.inProgress)) return; // nothing merged: the task keeps awaiting the PO
    const files = update.conflicts.length ? update.conflicts.join(', ') : 'none';
    await this.db.transaction(async (tx) => {
      await tx.update(approvals).set({ status: 'superseded' }).where(and(eq(approvals.id, approvalId), eq(approvals.status, 'approved')));
      const [task] = await tx.select({ status: tasks.status, version: tasks.version }).from(tasks).where(eq(tasks.id, taskId)).for('update');
      if (task?.status !== 'AWAITING_HUMAN_APPROVAL') return;
      await this.workflow.transition({
        taskId, to: 'CHANGES_REQUESTED', actor: ACTOR, expectedVersion: task.version,
        reason: `GitHub would not merge the approved head: it conflicts with ${update.defaultBranch}. The platform merged ${update.defaultBranch} into the task branch; conflicts left to resolve: ${files}.`,
      }, tx);
    });
  }
}
