import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../database/database.module.js';

/**
 * Would "taskId depends on dependsOnId" close a cycle? It does exactly when taskId is already reachable from
 * dependsOnId by following existing depends-on edges (or the edge is a self-loop).
 *
 * Callers must hold the project's dependency lock (`lockDependencies`) so concurrent edges cannot jointly close a
 * cycle that neither transaction sees on its own.
 */
export async function wouldCreateCycle(tx: DbOrTx, taskId: string, dependsOnId: string): Promise<boolean> {
  if (taskId === dependsOnId) return true;
  const result = await tx.execute(sql`
    WITH RECURSIVE reachable(id) AS (
      SELECT depends_on_id FROM task_dependencies WHERE task_id = ${dependsOnId}
      UNION
      SELECT d.depends_on_id FROM task_dependencies d JOIN reachable r ON d.task_id = r.id
    )
    SELECT 1 AS hit FROM reachable WHERE id = ${taskId} LIMIT 1`);
  return result.rows.length > 0;
}

/** Serialises dependency-graph edits within one project for the rest of the transaction. */
export async function lockDependencies(tx: DbOrTx, projectId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`aether.task_deps:${projectId}`}))`);
}
