import { and, desc, eq, isNotNull, sql } from 'drizzle-orm';
import type { DbOrTx } from '../database/database.module.js';
import { approvals, taskTransitions } from '../database/schema.js';

export interface ProductOwnerNote {
  note: string;
  fromStatus: string;
  toStatus: string;
  at: string;
}

const MAX_NOTES = 10;
const MAX_NOTE = 2000;

/**
 * IN-137: the reasons people gave when they moved the task (an unblock, for instance), newest first. They are the
 * Product Owner's decisions on the task, so agents get them as platform data, not as a claim of another agent.
 */
export async function productOwnerNotes(db: DbOrTx, taskId: string): Promise<ProductOwnerNote[]> {
  const rows = await db
    .select({ reason: taskTransitions.reason, fromStatus: taskTransitions.fromStatus, toStatus: taskTransitions.toStatus, at: taskTransitions.occurredAt })
    .from(taskTransitions)
    .where(and(eq(taskTransitions.taskId, taskId), isNotNull(taskTransitions.reason), sql`${taskTransitions.actor}->>'type' = 'human'`))
    .orderBy(desc(taskTransitions.occurredAt))
    .limit(MAX_NOTES);
  return rows
    .filter((r) => r.reason!.trim() !== '')
    .map((r) => ({ note: r.reason!.slice(0, MAX_NOTE), fromStatus: r.fromStatus, toStatus: r.toStatus, at: r.at.toISOString() }));
}

export interface ApprovedDecision {
  summary: string;
  approvedAt: string;
  /** IN-161: what the ADR decided (clipped), so an agent can check work against it, not only its title. */
  decision?: string;
}

const MAX_DECISIONS = 50;
const MAX_DECISION = 4000;

type AdrDetails = { adr?: { decision?: unknown }; revision?: { adr?: { decision?: unknown }; supersedesDocumentId?: unknown } };

/**
 * IN-144: the architecture decisions (ADRs) the Product Owner approved in this project, newest first. A task gated on
 * "the PO approved ADR-001" can only be checked against the platform's approvals, which live outside the repository.
 * IN-161: each carries its decision text; an ADR whose approved revision replaced it is left out, so "ADR-002" means
 * the revision in force, not the original it superseded.
 */
export async function approvedArchitectureDecisions(db: DbOrTx, projectId: string): Promise<ApprovedDecision[]> {
  const rows = await db
    .select({ summary: approvals.summary, at: approvals.decidedAt, subjectId: approvals.subjectId, details: approvals.details })
    .from(approvals)
    .where(and(eq(approvals.projectId, projectId), eq(approvals.kind, 'architecture'), eq(approvals.status, 'approved')))
    .orderBy(desc(approvals.decidedAt))
    .limit(MAX_DECISIONS);
  const details = (r: (typeof rows)[number]) => (r.details ?? {}) as AdrDetails;
  const superseded = new Set(rows.map((r) => details(r).revision?.supersedesDocumentId).filter((id): id is string => typeof id === 'string'));
  return rows
    .filter((r) => !superseded.has(r.subjectId))
    .map((r) => {
      const d = details(r);
      const decision = d.revision?.adr?.decision ?? d.adr?.decision;
      return {
        summary: r.summary,
        approvedAt: (r.at ?? new Date(0)).toISOString(),
        ...(typeof decision === 'string' && decision ? { decision: decision.slice(0, MAX_DECISION) } : {}),
      };
    });
}
