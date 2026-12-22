import type { Finding } from '@aether/contracts';
import { and, desc, eq } from 'drizzle-orm';
import { newId } from '../common/ids.js';
import type { Tx } from '../database/database.module.js';
import { pullRequests, reviewFindings, type ReviewKind, type ReviewOutcome, type ReviewRow, reviews } from '../database/schema.js';

export interface NewReview {
  pullRequestId: string;
  runId: string;
  reviewerAgentId: string;
  kind: ReviewKind;
  headSha: string;
  outcome: ReviewOutcome;
  summary: string;
  report: Record<string, unknown>;
  stale: boolean;
  findings: Finding[];
}

/** IN-87: a review and its findings. A CRITICAL finding is blocking, whatever the reviewer said (doc 05 §5.7). */
export async function insertReview(tx: Tx, r: NewReview): Promise<string> {
  const id = newId();
  await tx.insert(reviews).values({
    id, pullRequestId: r.pullRequestId, runId: r.runId, reviewerAgentId: r.reviewerAgentId, kind: r.kind, headSha: r.headSha,
    outcome: r.outcome, summary: r.summary, report: r.report, stale: r.stale,
  });
  if (r.findings.length) {
    await tx.insert(reviewFindings).values(r.findings.map((f) => ({
      id: newId(), reviewId: id, severity: f.severity, category: f.category, file: f.file ?? null, line: f.line ?? null, title: f.title,
      rationale: f.rationale, suggestion: f.suggestion ?? null, blocking: f.blocking || f.severity === 'CRITICAL',
    })));
  }
  return id;
}

/** The task's latest review of `kind` that is not stale, or null. */
export async function latestReview(tx: Tx, taskId: string, kind: ReviewKind): Promise<ReviewRow | null> {
  const [row] = await tx
    .select({ r: reviews })
    .from(reviews)
    .innerJoin(pullRequests, eq(pullRequests.id, reviews.pullRequestId))
    .where(and(eq(pullRequests.taskId, taskId), eq(reviews.kind, kind), eq(reviews.stale, false)))
    .orderBy(desc(reviews.createdAt))
    .limit(1);
  return row?.r ?? null;
}
