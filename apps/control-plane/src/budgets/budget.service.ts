import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import type { DbOrTx } from '../database/database.module.js';

/** Below this, a budget counts as spent: no run is ever handed a cost limit of 0, which the runtime reads as "none". */
export const BUDGET_EPSILON_USD = 0.0001;

export interface BudgetLine {
  limitUsd: number;
  spentUsd: number;
  /** What runs already in flight may still spend: their cost limit less what their attempts spent (an upper bound). */
  reservedUsd: number;
  /** limit − spent − reserved, never below 0. */
  remainingUsd: number;
}

export interface BudgetState {
  /** This UTC calendar month's spend of the project's runs. */
  project: BudgetLine;
  /** All the spend of the task's runs; null for a run with no task. */
  task: BudgetLine | null;
  /** Which budget is spent (by recorded spend alone), the task's first; null while both have money left. */
  exhausted: 'project' | 'task' | null;
  /** Not spent, but runs in flight hold what is left: a new run waits for them. */
  heldByRunsInFlight: boolean;
}

const line = (limitUsd: number, spent: unknown, reserved: unknown): BudgetLine => {
  const spentUsd = Number(spent ?? 0);
  const reservedUsd = Number(reserved ?? 0);
  return { limitUsd, spentUsd, reservedUsd, remainingUsd: Math.max(0, limitUsd - spentUsd - reservedUsd) };
};

/**
 * Per-task and per-project budgets (M7c, TH10, U-15). Spend is what llm_calls recorded (the control plane is the
 * cost authority, IN-19); a project's null budget columns mean the configured defaults. Runs in flight (CLAIMED,
 * RUNNING) other than `exceptRootRunId` reserve their cost limit, so concurrent runs cannot each spend what is left.
 */
@Injectable()
export class BudgetService {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /** Serializes the claims of one project's runs, so two claims never hand out the same remaining budget. */
  async lockProject(tx: DbOrTx, projectId: string): Promise<void> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`aether.budget:${projectId}`}))`);
  }

  async state(tx: DbOrTx, projectId: string, taskId: string | null, opts: { now?: Date; exceptRootRunId?: string } = {}): Promise<BudgetState> {
    const now = opts.now ?? new Date();
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const except = opts.exceptRootRunId ?? null;
    const { rows } = await tx.execute<{
      monthly: string | null; per_task: string | null; project_spent: string | null; task_spent: string | null; project_reserved: string | null; task_reserved: string | null;
    }>(sql`
      WITH flight AS (
        SELECT r.task_id,
               greatest(0, coalesce((r.limits->>'maxCostUsd')::numeric, 0)
                 - coalesce((SELECT sum(c.cost_usd) FROM llm_calls c JOIN agent_runs a ON a.id = c.run_id WHERE a.root_run_id = r.root_run_id), 0)) AS headroom
        FROM agent_runs r
        WHERE r.project_id = ${projectId} AND r.status IN ('CLAIMED', 'RUNNING') AND (${except}::uuid IS NULL OR r.root_run_id <> ${except}::uuid)
      )
      SELECT p.budget_usd_monthly AS monthly, p.budget_usd_per_task AS per_task,
             (SELECT sum(c.cost_usd) FROM llm_calls c JOIN agent_runs r ON r.id = c.run_id
               WHERE r.project_id = p.id AND c.occurred_at >= ${month}) AS project_spent,
             (SELECT sum(c.cost_usd) FROM llm_calls c JOIN agent_runs r ON r.id = c.run_id
               WHERE ${taskId}::uuid IS NOT NULL AND r.task_id = ${taskId}::uuid) AS task_spent,
             (SELECT sum(headroom) FROM flight) AS project_reserved,
             (SELECT sum(headroom) FROM flight WHERE ${taskId}::uuid IS NOT NULL AND flight.task_id = ${taskId}::uuid) AS task_reserved
      FROM projects p WHERE p.id = ${projectId}`);
    const row = rows[0];
    const project = line(row?.monthly ? Number(row.monthly) : this.config.BUDGET_PROJECT_MONTHLY_USD_DEFAULT, row?.project_spent, row?.project_reserved);
    const task = taskId ? line(row?.per_task ? Number(row.per_task) : this.config.BUDGET_TASK_USD_DEFAULT, row?.task_spent, row?.task_reserved) : null;
    const spentOut = (l: BudgetLine) => l.limitUsd - l.spentUsd < BUDGET_EPSILON_USD;
    const exhausted = task && spentOut(task) ? 'task' : spentOut(project) ? 'project' : null;
    const heldByRunsInFlight = !exhausted && (project.remainingUsd < BUDGET_EPSILON_USD || (task !== null && task.remainingUsd < BUDGET_EPSILON_USD));
    return { project, task, exhausted, heldByRunsInFlight };
  }
}
