import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import type { DbOrTx } from '../database/database.module.js';

export interface BudgetLine {
  limitUsd: number;
  spentUsd: number;
  remainingUsd: number;
}

export interface BudgetState {
  /** This UTC calendar month's spend of the project's runs. */
  project: BudgetLine;
  /** All the spend of the task's runs; null for a run with no task. */
  task: BudgetLine | null;
  /** Which budget is spent, the task's first; null while both have money left. */
  exhausted: 'project' | 'task' | null;
}

const line = (limitUsd: number, spent: unknown): BudgetLine => {
  const spentUsd = Number(spent ?? 0);
  return { limitUsd, spentUsd, remainingUsd: Math.max(0, limitUsd - spentUsd) };
};

/**
 * Per-task and per-project budgets (M7c, TH10, U-15). Spend is what llm_calls recorded (the control plane is the
 * cost authority, IN-19); a project's null budget columns mean the configured defaults.
 */
@Injectable()
export class BudgetService {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  async state(tx: DbOrTx, projectId: string, taskId: string | null, now = new Date()): Promise<BudgetState> {
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const { rows } = await tx.execute<{ monthly: string | null; per_task: string | null; project_spent: string | null; task_spent: string | null }>(sql`
      SELECT p.budget_usd_monthly AS monthly, p.budget_usd_per_task AS per_task,
             (SELECT sum(c.cost_usd) FROM llm_calls c JOIN agent_runs r ON r.id = c.run_id
               WHERE r.project_id = p.id AND c.occurred_at >= ${month}) AS project_spent,
             (SELECT sum(c.cost_usd) FROM llm_calls c JOIN agent_runs r ON r.id = c.run_id
               WHERE ${taskId}::uuid IS NOT NULL AND r.task_id = ${taskId}::uuid) AS task_spent
      FROM projects p WHERE p.id = ${projectId}`);
    const row = rows[0];
    const project = line(row?.monthly ? Number(row.monthly) : this.config.BUDGET_PROJECT_MONTHLY_USD_DEFAULT, row?.project_spent);
    const task = taskId ? line(row?.per_task ? Number(row.per_task) : this.config.BUDGET_TASK_USD_DEFAULT, row?.task_spent) : null;
    const exhausted = task && task.remainingUsd <= 0 ? 'task' : project.remainingUsd <= 0 ? 'project' : null;
    return { project, task, exhausted };
  }
}
