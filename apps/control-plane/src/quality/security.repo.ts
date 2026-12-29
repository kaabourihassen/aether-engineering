import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Tx } from '../database/database.module.js';
import { pullRequests, type ReviewRow, reviews, securityFindings } from '../database/schema.js';

/** M5c (IN-102): the task's latest non-stale security review at `headSha`, or null. */
export async function latestSecurityReview(tx: Tx, taskId: string, headSha: string): Promise<ReviewRow | null> {
  const [row] = await tx
    .select({ r: reviews })
    .from(reviews)
    .innerJoin(pullRequests, eq(pullRequests.id, reviews.pullRequestId))
    .where(and(eq(pullRequests.taskId, taskId), eq(reviews.kind, 'security'), eq(reviews.headSha, headSha), eq(reviews.stale, false)))
    .orderBy(desc(reviews.createdAt))
    .limit(1);
  return row?.r ?? null;
}

/** Doc 05 §5.9: the review's open CRITICAL/HIGH findings. Only a human status change closes one (IN-104). */
/**
 * IN-142 (PO decision 2026-12-29): the severities a comment round (T9C) resolves. LOW and NIT comments go on to the
 * PO's merge approval without one: resolving them added code that drew new LOW comments, round after round.
 */
export const COMMENT_SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM'] as const;

/** IN-140, IN-142: a security review's open findings of MEDIUM and above (the comments to resolve). */
export async function openSecurityFindings(tx: Tx, reviewId: string): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(securityFindings)
    .where(and(eq(securityFindings.reviewId, reviewId), eq(securityFindings.status, 'open'), inArray(securityFindings.severity, [...COMMENT_SEVERITIES])));
  return row?.n ?? 0;
}

export async function openBlockingSecurityFindings(tx: Tx, reviewId: string): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(securityFindings)
    .where(and(eq(securityFindings.reviewId, reviewId), eq(securityFindings.status, 'open'), inArray(securityFindings.severity, ['CRITICAL', 'HIGH'])));
  return row?.n ?? 0;
}
