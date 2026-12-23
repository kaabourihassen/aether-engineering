# Runbook: budgets

Budgets stop agents from spending without limit (doc 13 TH10, U-15). The control plane enforces them from the LLM calls it records (IN-19, IN-122).

## The budgets

| Budget | Default | What counts |
|---|---|---|
| Per task | `BUDGET_TASK_USD_DEFAULT` = $25 | Every LLM call of the task's runs, all attempts included, for the task's whole life |
| Per project per month | `BUDGET_PROJECT_MONTHLY_USD_DEFAULT` = $300 | Every LLM call of the project's runs in the current UTC calendar month |
| Per run | The agent definition's `limits.max_cost_usd` | The run and its earlier attempts |

A project uses the defaults until the PO sets its own values. There is no unlimited budget.

## What happens when a budget runs out

- **A run about to start:** it is not started. The run goes `NEEDS_HUMAN` with `BUDGET_EXCEEDED`, its task goes `BLOCKED` with reason `BUDGET_EXCEEDED`, and both are audited (`budget.exceeded`).
- **A run in progress:** when it is claimed, its cost limit is lowered to what the task and project budgets have left, so the runtime stops it there (`LIMIT_EXCEEDED`, code `MAX_COST`). The overshoot is at most the one LLM call that crossed the limit. The task is blocked with the run's `MAX_COST` reason; if it is unblocked without more budget, the next run is refused and the task is blocked `BUDGET_EXCEEDED`.
- **Runs at the same time:** every run in flight reserves its full cost limit, less what it has spent. A run claimed while the others hold what is left waits `QUEUED` and is tried again later (`run.deferred`, `BUDGET_RESERVED`). It is not blocked.
- **A remainder below $0.0001** counts as spent.
- **A task waiting to be assigned:** the scheduler leaves it `READY` until there is budget again.

The Costs and Quality screens show what each project spent.

## Raising a budget and resuming the work

1. As the PO (owner role), set the project's budgets, in dollars with whole cents. `null` resets a budget to the default:

   ```bash
   curl -X PATCH "$AETHER/api/v1/projects/<projectId>" -H 'content-type: application/json' -H "x-csrf-token: $CSRF" -b cookies.txt \
     -d '{"budgetUsdPerTask": 40, "budgetUsdMonthly": 500}'
   ```

   The change is audited as `project.budget_updated`, with the old and the new values.
2. Unblock each task blocked with `BUDGET_EXCEEDED` (T22). Only the PO can lift this block. The task returns to the state it was in, and its next run starts with the new budget.

A new month resets the project budget on its own. Tasks blocked by that budget still wait for the PO to unblock them.

Planning runs (the Tech Lead's architecture and breakdown runs) refused for budget are not retried, and the plan's failure is audited (`architecture.failed` or `breakdown.failed`). After raising the budget, resume the plan: `POST /api/v1/projects/{id}/plans/{planId}/resume`.
