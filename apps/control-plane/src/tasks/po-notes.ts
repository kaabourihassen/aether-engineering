import { and, desc, eq, isNotNull, sql } from 'drizzle-orm';
import type { DbOrTx } from '../database/database.module.js';
import { taskTransitions } from '../database/schema.js';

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
