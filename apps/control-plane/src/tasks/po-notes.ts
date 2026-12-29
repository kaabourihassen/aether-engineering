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
}

const MAX_DECISIONS = 50;

/**
 * IN-144: the architecture decisions (ADRs) the Product Owner approved in this project, newest first. A task gated on
 * "the PO approved ADR-001" can only be checked against the platform's approvals, which live outside the repository.
 */
export async function approvedArchitectureDecisions(db: DbOrTx, projectId: string): Promise<ApprovedDecision[]> {
  const rows = await db
    .select({ summary: approvals.summary, at: approvals.decidedAt })
    .from(approvals)
    .where(and(eq(approvals.projectId, projectId), eq(approvals.kind, 'architecture'), eq(approvals.status, 'approved')))
    .orderBy(desc(approvals.decidedAt))
    .limit(MAX_DECISIONS);
  return rows.map((r) => ({ summary: r.summary, approvedAt: (r.at ?? new Date(0)).toISOString() }));
}
