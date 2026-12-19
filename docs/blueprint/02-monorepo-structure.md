# 02 — Monorepo Structure

## 1. Layout

```
aether-engineering/
├── apps/
│   ├── control-plane/              # NestJS — authoritative control plane
│   │   ├── src/
│   │   │   ├── main.ts
│   │   │   ├── app.module.ts
│   │   │   ├── common/             # filters, interceptors, guards, problem+json, pagination
│   │   │   ├── infrastructure/     # database, queue, outbox, telemetry, config, crypto
│   │   │   └── modules/            # one folder per bounded module (see 03)
│   │   ├── migrations/             # SQL migrations (reviewed by humans)
│   │   └── test/                   # integration + e2e (Testcontainers)
│   └── dashboard/                  # React + TypeScript (Vite)
│       └── src/
│           ├── app/                # routing, providers, auth
│           ├── features/           # projects, tasks, agents, runs, prs, approvals, costs, settings
│           ├── components/         # shared UI
│           └── api/                # generated client from OpenAPI
│
├── services/
│   ├── agent-runtime/              # Python — LangGraph agent execution plane
│   │   ├── pyproject.toml
│   │   ├── src/aether_runtime/     # see 04
│   │   └── tests/
│   └── executor/                   # Python — trusted workspace & sandbox manager (no LLM)
│       ├── pyproject.toml
│       ├── src/aether_executor/
│       │   ├── api/                # FastAPI routers
│       │   ├── workspaces/         # mirrors, worktrees, metadata
│       │   ├── sandbox/            # container lifecycle, exec, limits
│       │   ├── git/                # host-side git with explicit --git-dir
│       │   ├── policy/             # command policy engine
│       │   ├── evidence/           # test-run capture, artifact collection
│       │   └── scanners/           # gitleaks, semgrep, osv-scanner wrappers
│       └── tests/
│
├── packages/
│   ├── contracts/                  # SINGLE SOURCE OF TRUTH for cross-service schemas
│   │   ├── schemas/                # JSON Schema 2020-12, one file per contract
│   │   │   ├── runs/               # RunSpec, AgentRunResult, RunEvent, Heartbeat…
│   │   │   ├── tools/              # tool input/output schemas
│   │   │   ├── outputs/            # ProjectPlan, ReviewReport, QAReport…
│   │   │   └── common/             # ids, money, errors, evidence refs
│   │   ├── generated/ts/           # → @aether/contracts (TS types + Ajv validators)
│   │   ├── generated/python/       # → aether_contracts (Pydantic v2 models)
│   │   └── scripts/codegen.*       # CI fails if generated output is stale
│   ├── tsconfig/                   # shared TS configs
│   └── eslint-config/
│
├── agents/                         # Agent definitions as versioned data
│   ├── definitions/                # <agent-key>.yaml: identity, tools, limits, model policy
│   ├── prompts/
│   │   ├── _constitution.md        # shared organisation preamble
│   │   └── <agent-key>.md          # individual system prompts (see 06)
│   ├── policies/                   # org memory seed: engineering standards, PR template…
│   └── evals/                      # eval datasets per agent (see 14)
│
├── sandbox-images/                 # Dockerfiles for untrusted execution images
│   ├── base/                       # non-root user 10001, minimal tools
│   ├── node/                       # node LTS + pnpm/npm/yarn
│   ├── python/                     # python + uv/pip
│   └── polyglot/                   # node + python (default for full-stack repos)
│
├── infra/
│   ├── compose/
│   │   ├── docker-compose.yml               # core stack
│   │   ├── docker-compose.observability.yml # otel, jaeger, langfuse
│   │   ├── docker-compose.dev.yml           # hot reload, exposed debug ports
│   │   └── secrets/                         # .gitignored; README explains each file
│   ├── egress-proxy/                        # allowlist config
│   ├── otel-collector/
│   └── postgres/init/                       # extensions, roles
│
├── docs/
│   ├── blueprint/                  # this document set
│   ├── adr/                        # ADR-NNNN-*.md (platform's own decisions)
│   └── runbooks/                   # backup, restore, key rotation, incident
│
├── scripts/                        # dev bootstrap, seed, key generation
├── .github/workflows/              # CI for the platform itself
├── package.json, pnpm-workspace.yaml, turbo.json
├── pyproject.toml (uv workspace root), uv.lock
└── Makefile                        # one-word entry points: make up / test / lint / codegen
```

## 2. Tooling

| Concern | Choice | Reason |
|---|---|---|
| TS workspace | pnpm workspaces + Turborepo | Fast, strict dependency isolation, cached task graph |
| Python workspace | uv workspace (two members: runtime, executor) + shared `aether_contracts` | Fast, reproducible lockfile, a single toolchain |
| Contracts | JSON Schema → `json-schema-to-typescript` + Ajv (TS), `datamodel-code-generator` (Pydantic v2) | Language-neutral source of truth; both sides validate at runtime |
| Public API spec | OpenAPI 3.1 generated from NestJS decorators → dashboard client via `openapi-typescript` | The dashboard client can never drift from the API |
| Lint/format | ESLint + Prettier; Ruff + mypy (strict) | Strong typing on both sides |
| Tests | Jest/Vitest (TS), pytest (Py), Testcontainers (both) | See 14 |
| Commits | Conventional Commits | Feeds release notes for the platform itself |

## 3. Conventions

- **Dependency rule:** `apps/*` and `services/*` may depend on `packages/*`. Packages never depend on apps. Apps and services never import each other; they talk over contracts.
- **Versioning:** contracts carry `schemaVersion` (semver). Agent definitions and prompts carry semver, and every run records the exact `agent_version` + `prompt_sha256`.
- **Environment config:** 12-factor env vars validated at boot (Zod in NestJS, pydantic-settings in Python). Secrets are file-based (`*_FILE` env vars pointing to Docker secrets) and never live in `.env` files that are committed.
- **CI (platform repo):** lint → typecheck → codegen-drift check → unit → integration (Testcontainers) → sandbox security tests → build images → e2e smoke with a fake LLM (see 14).
