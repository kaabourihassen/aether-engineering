import { and, desc, eq, sql } from 'drizzle-orm';
import { newId } from '../common/ids.js';
import type { Tx } from '../database/database.module.js';
import { bugReports, type QaReportRow, qaReports } from '../database/schema.js';

export interface NewBug {
  title: string;
  severity: string;
  body: Record<string, unknown>;
  testRunId: string | null;
}
export interface NewQaReport {
  taskId: string;
  pullRequestId: string;
  runId: string;
  headSha: string;
  verdict: 'PASSED' | 'FAILED';
  report: Record<string, unknown>;
  stale: boolean;
  /** Computed by the platform from signed test runs (IN-96), never the agent's claim. */
  allCriteriaVerified: boolean;
  bugs: NewBug[];
}

/** IN-94: a QA report and the bug reports it files. */
export async function insertQaReport(tx: Tx, r: NewQaReport): Promise<{ id: string; bugIds: string[] }> {
  const id = newId();
  await tx.insert(qaReports).values({
    id, taskId: r.taskId, pullRequestId: r.pullRequestId, runId: r.runId, headSha: r.headSha, verdict: r.verdict, report: r.report,
    stale: r.stale, allCriteriaVerified: r.allCriteriaVerified,
  });
  const bugIds = r.bugs.map(() => newId());
  if (r.bugs.length) {
    await tx.insert(bugReports).values(r.bugs.map((b, i) => ({
      id: bugIds[i]!, qaReportId: id, taskId: r.taskId, title: b.title, severity: b.severity, body: b.body, testRunId: b.testRunId,
    })));
  }
  return { id, bugIds };
}

/** The task's latest QA report that is not stale, or null. */
export async function latestQaReport(tx: Tx, taskId: string): Promise<QaReportRow | null> {
  const [row] = await tx
    .select()
    .from(qaReports)
    .where(and(eq(qaReports.taskId, taskId), eq(qaReports.stale, false)))
    .orderBy(desc(qaReports.createdAt))
    .limit(1);
  return row ?? null;
}

export async function bugCount(tx: Tx, qaReportId: string): Promise<number> {
  const [row] = await tx.select({ n: sql<number>`count(*)::int` }).from(bugReports).where(eq(bugReports.qaReportId, qaReportId));
  return row?.n ?? 0;
}
