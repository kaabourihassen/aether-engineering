import { Inject, Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { parseBody, problems } from '../common/problem.js';
import { DB, type Db } from '../database/database.module.js';
import { TERMINAL } from '../workflow/task-state-machine.js';

const DAY_MS = 86_400_000;
const MAX_SPAN_DAYS = 366;
const DEFAULT_SPAN_DAYS = 30;
const BLOCKED_LIMIT = 20;
/** A real calendar day: 2026-02-30 is refused, not rolled over to March. */
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => { const d = new Date(`${s}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; }, 'not a calendar day');

export const RangeQuery = z.object({ from: date.optional(), to: date.optional() });
export const CostsQuery = RangeQuery.extend({ groupBy: z.enum(['day', 'project', 'agent', 'model']).default('day') });
export type GroupBy = z.infer<typeof CostsQuery>['groupBy'];

/** A half-open UTC day range [from, to) (IN-115). */
export interface Range {
  from: Date;
  to: Date;
}

const day = (d: Date) => d.toISOString().slice(0, 10);
/** numeric → number, rounded to the 6 decimals llm_calls stores. */
const usd = (v: unknown) => Math.round(Number(v ?? 0) * 1e6) / 1e6;
/** part / whole, or null over nothing (M7c: a rate over an empty range is not 0). */
const rate = (part: number, whole: number) => (whole ? part / whole : null);

const GROUP_KEY: Record<GroupBy, SQL> = {
  day: sql`to_char(c.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
  project: sql`r.project_id::text`,
  agent: sql`r.agent_key`,
  model: sql`c.model`,
};

@Injectable()
export class MetricsService {
  constructor(@Inject(DB) private readonly db: Db) {}

  range(query: unknown): Range {
    const q = parseBody(RangeQuery, query);
    const tomorrow = new Date(Date.parse(day(new Date())) + DAY_MS);
    const given = (s: string | undefined) => (s ? new Date(`${s}T00:00:00Z`) : undefined);
    let from = given(q.from);
    let to = given(q.to);
    // One bound alone gets the default span from it, never more than up to tomorrow.
    if (from && !to) to = new Date(Math.min(from.getTime() + DEFAULT_SPAN_DAYS * DAY_MS, tomorrow.getTime()));
    to ??= tomorrow;
    from ??= new Date(to.getTime() - DEFAULT_SPAN_DAYS * DAY_MS);
    const span = (to.getTime() - from.getTime()) / DAY_MS;
    if (Number.isNaN(span) || span <= 0 || span > MAX_SPAN_DAYS) {
      throw problems.validation([{ path: 'from', message: `the range must be 1 to ${MAX_SPAN_DAYS} days, from before to` }]);
    }
    return { from, to };
  }

  async costs(query: unknown) {
    const { groupBy } = parseBody(CostsQuery, query);
    const r = this.range(query);
    const key = GROUP_KEY[groupBy];
    const rows = await this.db.execute<{ key: string | null; label: string | null; cost: string; calls: string; input: string; output: string }>(sql`
      SELECT ${key} AS key, max(p.name) AS label, sum(c.cost_usd) AS cost, count(*) AS calls,
             sum(c.input_tokens) AS input, sum(c.output_tokens) AS output
      FROM llm_calls c JOIN agent_runs r ON r.id = c.run_id LEFT JOIN projects p ON p.id = r.project_id
      WHERE c.occurred_at >= ${r.from} AND c.occurred_at < ${r.to}
      GROUP BY 1`);
    const groups = rows.rows.map((g) => ({
      key: g.key,
      label: groupBy === 'project' ? (g.label ?? 'Unassigned') : (g.key ?? '(none)'),
      costUsd: usd(g.cost), llmCalls: Number(g.calls), inputTokens: Number(g.input), outputTokens: Number(g.output),
    }));
    if (groupBy === 'day') groups.sort((a, b) => (a.key ?? '').localeCompare(b.key ?? ''));
    else groups.sort((a, b) => b.costUsd - a.costUsd || (a.label < b.label ? -1 : 1));
    // Totals from the same rows as the groups (one statement, one snapshot), summed exactly in micro-dollars.
    const micro = rows.rows.reduce((a, g) => a + BigInt(Math.round(Number(g.cost) * 1e6)), 0n);
    const add = (k: 'llmCalls' | 'inputTokens' | 'outputTokens') => groups.reduce((a, g) => a + g[k], 0);
    return {
      from: day(r.from), to: day(r.to), groupBy, totalUsd: Number(micro) / 1e6, llmCalls: add('llmCalls'),
      inputTokens: add('inputTokens'), outputTokens: add('outputTokens'), groups,
    };
  }

  async agents(query: unknown) {
    const r = this.range(query);
    // Runs are those queued in the range; cost is the calls made in it, so it equals /metrics/costs?groupBy=agent.
    const rows = await this.db.execute<{ agent_key: string; runs: string; succeeded: string; failed: string; avg_ms: string | null; cost: string | null }>(sql`
      SELECT r.agent_key, count(*) AS runs,
             count(*) FILTER (WHERE r.status = 'SUCCEEDED') AS succeeded,
             count(*) FILTER (WHERE r.status IN ('FAILED', 'LOST', 'NEEDS_HUMAN')) AS failed,
             avg(r.duration_ms) FILTER (WHERE r.status IN ('SUCCEEDED', 'FAILED', 'LOST', 'NEEDS_HUMAN')) AS avg_ms,
             (SELECT sum(c.cost_usd) FROM llm_calls c JOIN agent_runs x ON x.id = c.run_id
               WHERE x.agent_key = r.agent_key AND c.occurred_at >= ${r.from} AND c.occurred_at < ${r.to}) AS cost
      FROM agent_runs r
      WHERE r.queued_at >= ${r.from} AND r.queued_at < ${r.to}
      GROUP BY r.agent_key ORDER BY r.agent_key`);
    return {
      from: day(r.from), to: day(r.to),
      items: rows.rows.map((a) => {
        const succeeded = Number(a.succeeded);
        const failed = Number(a.failed);
        return {
          agentKey: a.agent_key, runs: Number(a.runs), succeeded, failed,
          successRate: succeeded + failed ? succeeded / (succeeded + failed) : null,
          avgDurationMs: a.avg_ms === null ? null : Math.round(Number(a.avg_ms)), costUsd: usd(a.cost),
        };
      }),
    };
  }

  /**
   * M7c (M7 AC 4): the quality rates of the range [from, to). Tasks: kind `task` whose move into DONE, REJECTED or
   * CANCELLED happened in the range; reviews and QA reports: created in the range; runs: finished in the range.
   */
  async quality(query: unknown) {
    const r = this.range(query);
    const terminal = sql.join([...TERMINAL].map((s) => sql`${s}`), sql`, `);
    const [tasksRow, reviewRows, qaRow, runsRow, tokensRow, blockedRow] = await Promise.all([
      this.db.execute<{ finished: string; done: string }>(sql`
        SELECT count(*) AS finished, count(*) FILTER (WHERE last.to_status = 'DONE') AS done
        FROM (SELECT DISTINCT ON (x.task_id) x.task_id, x.to_status, x.occurred_at
              FROM task_transitions x JOIN tasks t ON t.id = x.task_id
              WHERE t.kind = 'task' AND x.to_status IN (${terminal})
              ORDER BY x.task_id, x.occurred_at DESC) last
        WHERE last.occurred_at >= ${r.from} AND last.occurred_at < ${r.to}`),
      this.db.execute<{ kind: string; total: string; rejected: string }>(sql`
        SELECT kind, count(*) AS total,
               count(*) FILTER (WHERE outcome IN ('CHANGES_REQUESTED', 'REJECTED', 'BLOCK')) AS rejected
        FROM reviews WHERE created_at >= ${r.from} AND created_at < ${r.to} GROUP BY kind`),
      this.db.execute<{ total: string; failed: string }>(sql`
        SELECT count(*) AS total, count(*) FILTER (WHERE verdict = 'FAILED') AS failed
        FROM qa_reports WHERE created_at >= ${r.from} AND created_at < ${r.to}`),
      this.db.execute<{ finished: string; avg_ms: string | null }>(sql`
        SELECT count(*) AS finished, avg(duration_ms) AS avg_ms FROM agent_runs
        WHERE status IN ('SUCCEEDED', 'FAILED', 'LOST', 'NEEDS_HUMAN') AND finished_at >= ${r.from} AND finished_at < ${r.to}`),
      this.db.execute<{ input: string | null; output: string | null }>(sql`
        SELECT sum(input_tokens) AS input, sum(output_tokens) AS output FROM llm_calls
        WHERE occurred_at >= ${r.from} AND occurred_at < ${r.to}`),
      this.db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM tasks WHERE kind = 'task' AND status = 'BLOCKED'`),
    ]);
    const n = (v: unknown) => Number(v ?? 0);
    const t = tasksRow.rows[0];
    const kind = (k: string) => reviewRows.rows.find((x) => x.kind === k);
    const code = { total: n(kind('code')?.total), rejected: n(kind('code')?.rejected) };
    const security = { total: n(kind('security')?.total), blocked: n(kind('security')?.rejected) };
    const qa = { total: n(qaRow.rows[0]?.total), failed: n(qaRow.rows[0]?.failed) };
    const runs = runsRow.rows[0];
    return {
      from: day(r.from), to: day(r.to),
      tasks: { finished: n(t?.finished), done: n(t?.done), completionRate: rate(n(t?.done), n(t?.finished)) },
      codeReviews: { ...code, rejectionRate: rate(code.rejected, code.total) },
      securityReviews: { ...security, blockRate: rate(security.blocked, security.total) },
      qa: { ...qa, failureRate: rate(qa.failed, qa.total) },
      runs: { finished: n(runs?.finished), avgDurationMs: runs?.avg_ms === null || runs?.avg_ms === undefined ? null : Math.round(Number(runs.avg_ms)) },
      tokens: { input: n(tokensRow.rows[0]?.input), output: n(tokensRow.rows[0]?.output) },
      blockedTasks: n(blockedRow.rows[0]?.n),
    };
  }

  async overview() {
    const terminal = sql.join([...TERMINAL].map((s) => sql`${s}`), sql`, `);
    const [byStatus, blocked, blockedCount, running, pending, spend, projects] = await Promise.all([
      this.db.execute<{ status: string; n: string }>(sql`
        SELECT status, count(*) AS n FROM tasks WHERE kind = 'task' AND status NOT IN (${terminal}) GROUP BY status`),
      this.db.execute<{ id: string; key: string; title: string; project_id: string; blocked_reason: string | null }>(sql`
        SELECT id, key, title, project_id, blocked_reason FROM tasks WHERE kind = 'task' AND status = 'BLOCKED'
        ORDER BY updated_at DESC LIMIT ${BLOCKED_LIMIT}`),
      this.db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM tasks WHERE kind = 'task' AND status = 'BLOCKED'`),
      this.db.execute<{ agent_key: string; n: string }>(sql`
        SELECT agent_key, count(*) AS n FROM agent_runs WHERE status IN ('CLAIMED', 'RUNNING', 'PAUSED') GROUP BY agent_key ORDER BY agent_key`),
      this.db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM approvals WHERE status = 'pending'`),
      this.db.execute<{ s: string | null }>(sql`
        SELECT sum(cost_usd) AS s FROM llm_calls WHERE occurred_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`),
      this.db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM projects WHERE status <> 'archived'`),
    ]);
    return {
      activeTasksByStatus: Object.fromEntries(byStatus.rows.map((r) => [r.status, Number(r.n)])),
      blockedTasks: {
        count: Number(blockedCount.rows[0]?.n ?? 0),
        items: blocked.rows.map((b) => ({ id: b.id, key: b.key, title: b.title, projectId: b.project_id, blockedReason: b.blocked_reason })),
      },
      runningAgents: running.rows.map((r) => ({ agentKey: r.agent_key, runs: Number(r.n) })),
      pendingApprovals: Number(pending.rows[0]?.n ?? 0),
      spendMonthToDateUsd: usd(spend.rows[0]?.s),
      projects: Number(projects.rows[0]?.n ?? 0),
    };
  }
}
