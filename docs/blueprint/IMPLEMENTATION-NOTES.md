# Implementation notes and deviations from the blueprint

Changes made while building, each with its reason. None alters an approved architectural decision. Anything that would alter one goes back to the Product Owner first.

| # | Area | Blueprint said | Implemented | Why |
|---|---|---|---|---|
| IN-01 | API verbs (09) | `POST /runs/{id}:cancel` | `POST /runs/{id}/cancel` (same for pause/resume) | Express route parsing treats `:` as a parameter marker; a path segment is unambiguous. |
| IN-02 | Service identity (13 §3) | `service_identities` table | M1: one static token per service, from a secret file, compared in constant time | Enough for two services. The table arrives when token rotation does (M6). |
| IN-03 | Module system | not specified | Control plane and contracts are ESM | NestJS 12, jose 6 and uuid 14 ship only as ESM. |
| IN-04 | Toolchain pins | latest | TypeScript ~6.0, Vitest ^5.1, Python 3.12 (`.python-version`) | TS 6.0 is the version the NestJS 12 CLI targets. Vitest was first pinned to 3.2 for Node 22.11, then upgraded to 5.1 with Node 24.22.3. Python is pinned to 3.12 to match the images (uv had picked 3.14). |
| IN-05 | Codegen | datamodel-code-generator | Same tool, plus `--collapse-root-models` | Without it, `Uuid`-style `$defs` become wrapper RootModels that serialise incorrectly (`root=UUID(...)` in URLs). |
| IN-06 | Migrations (U-07) | Drizzle + reviewed SQL | Hand-written SQL plus a small migrator (checksums, advisory lock) | Drizzle is used only as the query builder; an integration test keeps it in sync with the SQL schema. |
| IN-07 | Queue client (U-12) | spike bullmq-python | bullmq-python 3.7 consumes jobs produced by bullmq-node 6.9 | The cross-language integration test (`python-runtime.test.ts`) is the spike's acceptance check. Green on 2026-12-19, see below. |
| IN-08 | Queue client | BullMQ connection options | Control plane hands BullMQ a constructed `ioredis` client (its own provider, closed on shutdown) | Under native ESM, BullMQ 6 cannot load ioredis itself. Found by the integration tests. |
| IN-09 | Lease timings | heartbeat 20 s / lease 60 s / reaper 30 s | Code defaults unchanged; the local compose stack uses 5 s / 20 s / 5 s (override in `infra/compose/.env`) | On one machine a crashed worker is detected in about 25 s instead of about 90 s; the extra load is negligible. |
| IN-10 | Ports | 3000 / 16686 | Host ports configurable (`AETHER_HTTP_PORT`, `AETHER_JAEGER_PORT`), still bound to 127.0.0.1 | The dev machine already uses port 3000. |
| IN-11 | Tracing UI | Jaeger | Jaeger 2.23; the smoke test uses the `/api/v3` query API | Jaeger v2 removed the v1 JSON endpoints. |
| IN-12 | Repositories (08 §2) | `repositories` tied to a GitHub App installation | M2: `installation_id` and `github_repo_id` nullable, no FK to `github_installations`; the PO registers a repository by hand (`POST /projects/{id}/repositories`) | Guard T2 (repository enabled) works before the GitHub App exists. M4 adds the FK and NOT NULL in an expand/contract migration. |
| IN-13 | Evidence guards (12) | guards read test runs, PRs, reviews, QA reports, merges | Until those sources exist (M3/M4) the facts carry `evidence: null` and every evidence-gated transition (T4–T8, T12–T20 paths, unblocking into an evidence-gated state) fails with `GUARD_FAILED` | Fail closed: a missing source never lets a task advance. No path to `MERGED` exists in M2. Caller-supplied evidence is recorded on the transition but never used to decide it. |
| IN-14 | Assignments (12) | `assignedAuthor` from `assignments` | Always `null` until M2b ships `agents` and `assignments` | No agent is classed DEV yet, so DEV transitions are denied. |
| IN-15 | API shape (09) | `DELETE /tasks/{id}/dependencies` with a body | `DELETE /tasks/{id}/dependencies/{dependsOnId}`; board filter `parent` maps to `parentId`; `If-Match` accepts `"3"`, `W/"3"` or `3` | Bodies on DELETE are dropped by some proxies and clients. Responses carry the task version as `ETag`. |

**U-12 resolved (2026-12-19):** bullmq-python consumes jobs produced by bullmq-node. This is proven by `python-runtime.test.ts` and the live compose smoke test, so the lease-polling fallback is not needed.
