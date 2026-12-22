import { Injectable } from '@nestjs/common';
import { desc, eq } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import type { Tx } from '../database/database.module.js';
import { pullRequests, tasks } from '../database/schema.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import { latestReview } from './reviews.repo.js';
import { latestSecurityReview, openBlockingSecurityFindings } from './security.repo.js';

/**
 * M5c (IN-105; doc 12 T8, T9; doc 05 §4 "in parallel with the reviewer"): the code review and, when the head needs
 * one, the security review finish in either order; the task moves once, when both are in at the PR's head:
 * CHANGES_REQUESTED or a security BLOCK (or an open CRITICAL/HIGH) → T9; otherwise → T8. Until then it waits in
 * IN_REVIEW. A REJECTED code review is ReviewPolicy's (T21). The state machine's guards check the same facts, so a
 * mistake here can refuse a move but never make one.
 */
@Injectable()
export class ReviewGate {
  constructor(private readonly workflow: WorkflowService) {}

  /** Returns the status the task moved to, or null while a review is still missing. */
  async settle(tx: Tx, taskId: string, actor: Actor, reason: string): Promise<string | null> {
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update');
    if (task?.status !== 'IN_REVIEW') return null;
    const [pr] = await tx.select().from(pullRequests).where(eq(pullRequests.taskId, taskId)).orderBy(desc(pullRequests.createdAt)).limit(1);
    if (pr?.state !== 'open') return null;
    const code = await latestReview(tx, taskId, 'code');
    if (!code || code.headSha !== pr.headSha || code.outcome === 'REJECTED') return null;
    const sec = await latestSecurityReview(tx, taskId, pr.headSha);
    if (pr.securitySha === pr.headSha && !sec) return null; // the security review is still running
    const blocks = !!sec && (sec.outcome === 'BLOCK' || (await openBlockingSecurityFindings(tx, sec.id)) > 0);
    const to = code.outcome === 'CHANGES_REQUESTED' || blocks ? 'CHANGES_REQUESTED' : 'REVIEW_APPROVED';
    await this.workflow.transition({ taskId, to, actor, expectedVersion: task.version, reason }, tx);
    return to;
  }
}
