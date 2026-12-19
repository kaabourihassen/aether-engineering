# Aether Engineering

A local-first, autonomous, multi-agent software engineering organisation. The design is in [`docs/blueprint/`](docs/blueprint/README.md); it was approved on 2026-12-19.

**Current milestone: M1 — Foundation.** The walking skeleton is a dummy `echo` agent run that travels the whole path: outbox → BullMQ → Python worker (lease and heartbeats) → events → result. It is fully audited and traced.

## Layout

| Path | What |
|---|---|
| `apps/control-plane` | NestJS. The single source of truth: auth, runs, outbox, audit, health |
| `services/agent-runtime` | Python. BullMQ consumer that runs agents (LangGraph from M2) |
| `services/executor` | Python. Trusted executor for sandboxes and git (health only in M1) |
| `packages/contracts` | JSON Schema → TS types + Ajv validators + Pydantic models (`pnpm codegen`) |
| `infra/` | Compose stack and OTel collector config |

## Prerequisites

Docker Desktop (WSL2 backend), Node 24 LTS, pnpm 10, Python 3.12 and uv. `make` is optional: every target is one plain command.

## Run it

```sh
make install                  # pnpm install + uv sync
make up                       # generates secrets on first run, builds, starts and waits for health
make owner EMAIL=you@example.com NAME="Your Name"   # password is read from stdin
AETHER_OWNER_EMAIL=... AETHER_OWNER_PASSWORD=... make smoke   # M1 acceptance checks against the live stack
```

- API: http://127.0.0.1:3000/api/v1/health (change the port with `AETHER_HTTP_PORT` in `infra/compose/.env`; see `.env.example`)
- Traces (Jaeger): http://127.0.0.1:16686

Both are bound to localhost only.

## Test

```sh
make test               # unit tests: TS + Python
make test-integration   # Testcontainers (Postgres + Redis) + the real Python runtime; needs Docker
make lint typecheck codegen-check
```
