# Performance baseline (M7e)

Measured on 2026-12-24 by `scripts/perf-baseline.mjs` in the CI job `performance-baseline`, [run 51461583691](https://github.com/kaabourihassen/aether-engineering/actions/runs/51461583691). The machine was a GitHub-hosted `ubuntu-latest` runner, running the compose stack (Postgres, Redis, control plane, agent runtime, executor). The runs used the echo agent with `durationSeconds: 0`, so no LLM was called and the figures are the platform's own overhead.

| Figure (ms) | n | p50 | p95 | max | CI ceiling (p95) |
|---|---|---|---|---|---|
| GET /api/v1/health | 200 | 1.4 | 2.1 | 2.8 | 50 |
| GET /api/v1/projects | 200 | 1.8 | 3.1 | 9.8 | 50 |
| GET /api/v1/runs/{id} | 200 | 2.4 | 3.6 | 9.8 | 50 |
| GET /api/v1/audit-events | 200 | 1.9 | 2.7 | 5.1 | 50 |
| echo run turnaround | 20 | 502.7 | 521.3 | 527.5 | 5213 |
| 20 echo runs at once | 1 | 1246 | 1246 | 1246 | 12460 |

- **Read routes:** 200 sequential calls each, after a warm-up, from the same runner over loopback.
- **Echo run turnaround:** create the run, then poll every 20 ms until `SUCCEEDED`, 20 runs one after another. It includes queueing through the outbox, the runtime's claim, events, heartbeat and completion.
- **20 echo runs at once:** submitted together; the figure is the time until the last one has `SUCCEEDED`.

Every PR re-measures these, and the job fails if a p95 goes over its ceiling: 10× the baseline, at least 50 ms. That catches a regression of that order without flaking on runner noise. After a change that moves a figure on purpose, re-baseline: copy the new figures from the job's summary into `performance-baseline.json` and set its ceilings by the same rule (`perf-baseline.test.ts` checks the rule).

These are baselines, not targets: the spec sets no latency objectives. Agent runs that call an LLM are dominated by the model's latency, which the LLM traces show (`llm.generation` spans).
