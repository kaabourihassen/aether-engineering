import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { ApprovalsService } from '../approvals/approvals.service.js';
import type { Actor } from '../audit/audit-hash.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import { agentRuns, type ApprovalRow, approvals, prCheckSuites, pullRequests, type PullRequestRow, tasks, type TaskRow } from '../database/schema.js';
import { retryOnConflict } from '../database/tx-retry.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { WorkflowHooks } from '../workflow/policy-hooks.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import { latestQaReport } from './qa.repo.js';
import { latestReview } from './reviews.repo.js';
import { latestSecurityReview, openBlockingSecurityFindings } from './security.repo.js';

export const REQUEST_MERGE = 'approvals.request_merge';
const ACTOR: Actor = { type: 'system', component: 'quality' };
const CI_FAILING = ['failure', 'timed_out', 'action_required', 'startup_failure'];

/**
 * M5d merge approval requests (IN-107; doc 12 T13, T16, §5.1): T13's effect asks the PO for one `merge` approval bound
 * to the PR head, with the evidence the decision rests on (the review, QA and security records, the cost, the risk
 * flags), all read from records; then T16 moves the task to AWAITING_HUMAN_APPROVAL. A replay finds the pending
 * approval of the head and only runs T16; a task restored into QA_PASSED (T22) asks again.
 */
@Injectable()
export class MergeApprovalPolicy implements OnModuleInit {
  private readonly logger = new Logger(MergeApprovalPolicy.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly hooks: WorkflowHooks,
    private readonly workflow: WorkflowService,
    private readonly approvals: ApprovalsService,
    private readonly outbox: OutboxService,
  ) {}

  onModuleInit(): void {
    this.hooks.onEffect(REQUEST_MERGE, (p) => this.request(String(p.taskId)));
    this.hooks.onApprovalDecided((tx, a) => this.onDecided(tx, a));
    this.hooks.onTaskTransitioned(async (tx, task, from) => {
      if (from === 'BLOCKED' && task.status === 'QA_PASSED') {
        await this.outbox.enqueue(tx, { type: REQUEST_MERGE, destination: `workflow:${REQUEST_MERGE}`, payload: { taskId: task.id } });
      }
    });
  }

  async request(taskId: string): Promise<void> {
    await retryOnConflict(() => this.db.transaction(async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update');
      if (task?.status !== 'QA_PASSED') return; // blocked, cancelled or moved on: a restore asks again
      const [pr] = await tx.select().from(pullRequests).where(eq(pullRequests.taskId, taskId)).orderBy(desc(pullRequests.createdAt)).limit(1);
      if (pr?.state !== 'open') {
        this.logger.warn(`task ${taskId} passed QA without an open pull request; no merge approval requested`);
        return;
      }
      const [pending] = await tx
        .select({ id: approvals.id })
        .from(approvals)
        .where(and(
          eq(approvals.subjectType, 'task'), eq(approvals.subjectId, taskId), eq(approvals.kind, 'merge'),
          eq(approvals.status, 'pending'), eq(approvals.boundSha, pr.headSha),
        ))
        .limit(1);
      const approvalId = pending?.id ?? (await this.create(tx, task, pr));
      await this.workflow.transition({ taskId, to: 'AWAITING_HUMAN_APPROVAL', actor: ACTOR, expectedVersion: task.version, approvalId }, tx);
    }));
  }

  /** IN-108 (doc 12 T18): the PO rejected the merge: the task goes back to the same developer with the note. */
  private async onDecided(tx: Tx, a: ApprovalRow): Promise<void> {
    if (a.kind !== 'merge' || a.status !== 'rejected' || a.subjectType !== 'task' || !a.decidedBy) return;
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, a.subjectId)).for('update');
    if (task?.status !== 'AWAITING_HUMAN_APPROVAL') return;
    await this.workflow.transition(
      { taskId: task.id, to: 'CHANGES_REQUESTED', actor: { type: 'human', userId: a.decidedBy }, expectedVersion: task.version, approvalId: a.id, reason: a.decisionNote ?? 'merge rejected' },
      tx,
    );
  }

  private async create(tx: Tx, task: TaskRow, pr: PullRequestRow): Promise<string> {
    const review = await latestReview(tx, task.id, 'code');
    const qa = await latestQaReport(tx, task.id);
    const sec = await latestSecurityReview(tx, task.id, pr.headSha);
    const openFindings = sec ? await openBlockingSecurityFindings(tx, sec.id) : 0;
    const [cost] = await tx.select({ usd: sql<string>`coalesce(sum(${agentRuns.costUsd}), 0)` }).from(agentRuns).where(eq(agentRuns.taskId, task.id));
    const [failing] = await tx
      .select({ id: prCheckSuites.id })
      .from(prCheckSuites)
      .where(and(eq(prCheckSuites.pullRequestId, pr.id), eq(prCheckSuites.headSha, pr.headSha), inArray(prCheckSuites.conclusion, CI_FAILING)))
      .limit(1);
    const riskFlags = [
      ...(pr.securitySha === pr.headSha ? (pr.securityReasons ?? []).map((r) => `security:${r}`) : []),
      ...(failing ? ['ci-failing'] : []),
      ...(openFindings ? ['open-security-findings'] : []),
    ];
    const approval = await this.approvals.request(tx, {
      projectId: task.projectId, kind: 'merge', subjectType: 'task', subjectId: task.id, boundSha: pr.headSha, requestedBy: ACTOR,
      summary: `Merge ${task.key} (PR #${pr.number}) at ${pr.headSha.slice(0, 7)}`,
      details: {
        pullRequest: { id: pr.id, number: pr.number, url: pr.url, headSha: pr.headSha },
        review: review ? { id: review.id, outcome: review.outcome } : null,
        qa: qa ? { id: qa.id, verdict: qa.verdict } : null,
        security: sec ? { id: sec.id, outcome: sec.outcome, openFindings } : null,
        costUsd: Number(cost?.usd ?? 0),
        riskFlags,
      },
    });
    return approval.id;
  }
}
