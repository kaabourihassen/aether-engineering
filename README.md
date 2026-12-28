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
- Dashboard: http://127.0.0.1:8080 (change the port with `AETHER_DASHBOARD_PORT`)
- Traces (Jaeger): http://127.0.0.1:16686

All are bound to localhost only.

### Dashboard

`make up` also builds and starts the dashboard (nginx serving the React app, with `/api` proxied to the control plane). Open http://127.0.0.1:8080 and sign in as the owner created with `make owner`. It covers projects, requirements, plans (with resume), the task board, the approval centre (plans and ADRs), and each run's live view with its model, prompt version, tokens, cost estimate and duration. `AETHER_OWNER_EMAIL=... AETHER_OWNER_PASSWORD=... make smoke-ui` runs the browser smoke test (Playwright; run `pnpm --filter @aether/dashboard exec playwright install chromium` once). For LLM traces in Langfuse, see the overlay below; it adds about 2 GB of RAM.

### LLM agents (API key)

LLM-backed agents call Anthropic. The key lives only in the agent runtime's Docker secret; the control plane never sees it. `make up` creates `infra/compose/secrets/anthropic_api_key` empty. Re-running it, even with `--force`, never overwrites that file. To enable the agents, create an API key in the Claude Console, put it in that file (one line, no quotes) and restart the runtime:

```sh
docker compose -f infra/compose/docker-compose.yml up -d --force-recreate agent-runtime
```

Without a key, LLM agents end `needs_human` with `LLM_NOT_CONFIGURED`. The `echo` agent works either way. Model prices (used to enforce each run's cost limit) are at `GET/PUT /api/v1/settings/model-prices`. Models are chosen by alias in `MODEL_ALIASES`. `ANTHROPIC_API_KEY=... uv run pytest services/agent-runtime/tests/test_anthropic_live.py` makes one real call. Without a key it is skipped.

### LLM agents (Claude Code subscription)

Instead of an API key, the agents can use your Claude Code subscription (D-15):

1. In your own terminal, run `claude setup-token` and sign in. It prints a long-lived token.
2. Put the token in `infra/compose/secrets/claude_code_oauth_token` (one line, no quotes). `make up` creates the file empty and never overwrites it.
3. Start the stack with `LLM_PROVIDER=claude-code`, for example `LLM_PROVIDER=claude-code make up`, or recreate the runtime with `LLM_PROVIDER=claude-code docker compose -f infra/compose/docker-compose.yml up -d --force-recreate agent-runtime`.

The token reaches only the `claude` process the runtime starts for each call. Claude Code runs there with none of its own tools and none of your settings, CLAUDE.md, hooks or plugins. Developer agents get only the platform's workspace tools, and the platform still verifies their work. Agent runs count against your subscription's usage limits.

### Memory (embeddings)

Project memory is searched with local embeddings: the `embeddings` service runs Hugging Face Text Embeddings Inference with `BAAI/bge-large-en-v1.5` (1024 dimensions). It is internal only, with no host port.

- **First start:** the model (~1.3 GB) is downloaded into the `embeddings-cache` volume, so the first `make up` needs internet access and can take several minutes. Later starts are offline.
- **Resources:** expect about 2 GB of RAM for the service, and CPU load while documents are indexed. On a small Docker Desktop VM (8 GB), running the integration tests while the whole stack is up can starve their Postgres containers. Stop the service first (`docker compose -f infra/compose/docker-compose.yml stop embeddings`) or give Docker more memory.
- **Changing the model:** set `EMBEDDING_MODEL` in `infra/compose/.env` (one variable for the control plane and the runtime). Chunks of the old model are ignored, and every document is re-indexed with the new model at the next control-plane boot.

Organization memory is seeded from `agents/policies/*.md` at boot. Without `EMBEDDINGS_URL` (for example a runtime started outside compose), memory is not indexed and a run that searches memory fails as `MEMORY_UNAVAILABLE` (and is retried). Organization memory follows `agents/policies/`: deleting a file there archives its document at the next boot. At every boot, active documents not indexed with the configured model are queued again, so changing `EMBEDDING_MODEL` re-indexes memory by itself. `EMBEDDINGS_URL=... uv run pytest services/agent-runtime/tests/test_tei_live.py` checks a live server. Without it the test is skipped.

### LLM traces (Langfuse, optional)

Each model call is also a Langfuse *generation*: model, prompt version (agent version and prompt SHA-256), tokens, cost estimate and latency. Only usage metadata is exported, never prompt or completion text. Langfuse v4 is self-hosted in an optional overlay with its own Postgres, ClickHouse, Redis and MinIO:

```sh
node scripts/init-secrets.mjs   # also writes the Langfuse keys and env files
docker compose -f infra/compose/docker-compose.yml -f infra/compose/docker-compose.observability.yml up -d --wait
```

- UI: http://127.0.0.1:3001. Sign in as `admin@aether.local` with the password in `infra/compose/secrets/langfuse_admin_password`. The project is `Aether`.
- With the overlay, the collector loads `infra/otel-collector/config.langfuse.yaml`. Jaeger still gets every span; Langfuse gets the runtime's `agent_run` and `llm.generation` spans only.
- The stack adds about 2 GB of RAM (1.8 GB measured at idle). Without the overlay nothing changes.

### From requirements to tasks

1. Create a project and a requirements draft (`POST /api/v1/projects/{id}/requirements`). Tag every requirement `REQ-<n>` (`REQ-1`, `REQ-2`, …): a document without ids is refused, because the plan must trace each one to a story. `packages/contracts/fixtures/requirements/sample-shop.md` is an example.
2. Submit it: `POST /api/v1/projects/{id}/requirements/{revision}/submit`. The Project Manager drafts a plan. The platform checks it (every requirement traced, no dependency cycle, criteria on every story) and re-plans up to 3 times. A valid plan appears in `GET /api/v1/approvals?status=pending`. Submitting a newer revision supersedes the pending plan.
3. Approve the plan (`POST /api/v1/approvals/{id}/approve`; reject with a `note` to have it re-planned). Epics and stories are created and the Tech Lead proposes an architecture. Each ADR draft becomes its own pending approval; rejecting one sends the Tech Lead back to revise. An ADR you already approved can still be revised: open it in the approval centre and use **Revise this decision** (`POST /api/v1/approvals/{id}/revise` with a `note`). The Tech Lead proposes a replacement together with the new text of every task that has not started, and nothing changes until you approve it.
4. Once no ADR is pending, the Tech Lead breaks the stories into tasks one story at a time (criteria, `required_role`, the project's repository when it has exactly one enabled). Tasks whose dependencies are done become READY, and the scheduler assigns them to the matching developer agent (ASSIGNED), which provisions the task's workspace (below). Developer agents start working in it in M3e.
5. If a Tech Lead step keeps failing (the LLM is down, the agent is disabled), the platform retries it and then records `architecture.failed` or `breakdown.failed` in the audit log. Once the cause is fixed, `POST /api/v1/projects/{id}/plans/{planId}/resume` restarts the step that stopped.

This needs the LLM key (above) and, for memory in the PM/TL context, the embeddings service.

### Execution engine (M3)

An assigned task gets its own git worktree, prepared by the executor. Agents never run git themselves; the executor does it for them. Code runs in hardened sandbox containers, which reach Docker only through `docker-socket-proxy`.

1. Build the sandbox images once: `docker compose -f infra/compose/docker-compose.yml --profile build build` (`aether/sandbox-{node,python,polyglot}:0.1.0`).
2. Seed a source repository into the data volume. A local directory becomes one commit on `main`:

   ```sh
   node scripts/seed-source-repo.mjs infra/sandbox/fixtures/hello-node hello-node
   ```

3. Register it on a project with its source and execution profile:

   ```json
   POST /api/v1/projects/{id}/repositories
   { "fullName": "acme/hello-node", "defaultBranch": "main",
     "cloneUrl": "file:///var/lib/aether/sources/hello-node.git",
     "executionProfile": { "sandboxImage": "node", "install": { "argv": ["npm", "ci"] }, "suites": { "unit": { "argv": ["npm", "test"] } } } }
   ```

   A public `https://` URL without credentials also works. Until the GitHub App arrives (M4), nothing else is accepted.
4. When a task of that repository is assigned, `GET /api/v1/tasks/{id}` shows its `workspace`: PROVISIONING, then READY with its branch (`aether/<task key>-<8 hex>`) and base SHA, or ERROR with the reason. Merging or cancelling the task deletes the workspace.

Everything lives in the `aether-data` volume, mounted in the executor at `/var/lib/aether`:

| Path | Contents |
|---|---|
| `sources/` | Seeded source repositories |
| `mirrors/<repository id>.git` | One bare mirror per repository |
| `workspaces/<workspace id>` | One worktree per task |
| `caches/<project id>/{npm,pip,uv}` | Package caches, mounted only in that project's install containers |
| `artifacts/<yyyy>/<mm>/<sha256>` | Command output and egress logs (redacted, content-addressed) |

To look inside, run `docker compose -f infra/compose/docker-compose.yml exec executor ls /var/lib/aether/workspaces`. A sandbox mounts only its own worktree (a volume subpath) at `/workspace`. It runs as uid 10001 with a read-only root filesystem, no capabilities, no network, and limits of 4 GiB, 2 CPUs and 512 processes.

Agents run commands with `POST /v1/workspaces/{id}/exec` on the executor, using their run's capability token:

```json
{ "argv": ["npm", "test"], "phase": "test" }
```

- **Argv only.** A shell (`sh -c`) needs `"allowShell": true` in the execution profile.
- **Allowlist per phase:**
  - `install` runs the profile's lockfile-respecting install command;
  - `test` and `build` run suites, `node`, `npm run <script>` and similar;
  - `tool` runs read-only tools such as `ls`, `cat`, `rg` and `sed -n`.
- **Never allowed:** `git`, `curl`, `sudo` and similar.
- **Network:** only installs have one. They go through `egress-proxy`, which reaches `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org` and the profile's `egressAllowlist`, and logs every request.
- **Results:**
  - exit code, timing, and each stream truncated at 2 MiB;
  - full output (and the egress log) stored as artifacts;
  - a command over its timeout (test 600 s, install 900 s, tool 60 s) is killed with its container.

#### Git and test evidence

Agents use git only through the executor, which runs it on the host side of the worktree:

| Route (executor) | Tool | Does |
|---|---|---|
| `POST /v1/workspaces/{id}/git:status` | `ws.git_status` | Branch, head, base, commits ahead, changed files (at most 5 000) |
| `POST /v1/workspaces/{id}/git:diff` | `ws.git_diff` | Diff against `base`, `HEAD` or a commit SHA (at most 1 MiB) |
| `POST /v1/workspaces/{id}/git:commit` | `ws.git_commit` | Commits the changes (or `paths`) with the `Aether-Task/Run/Agent` trailers |
| `POST /v1/workspaces/{id}/qa:run-suite` | `qa.run_suite` | Runs the profile's suite and returns its signed `TestRunRecord` |

- **Commits are refused** (403 `POLICY_DENIED` with a `reason`) for anything under `.git`, a symlink leaving the worktree, a file over 10 MiB, a secret file name such as `.env` or `id_rsa`, or a secret in the staged diff (`SECRET_DETECTED`, built-in patterns plus gitleaks). Nothing stays staged after a refusal. A message may not carry its own `Aether-*` trailers.
- **Test evidence** exists only as executor-signed records. The suite's command comes from the execution profile, never from the agent. A record is `dirty` when the worktree had uncommitted changes or the head moved during the run, and `scriptsChanged` when the branch changed the `package.json` scripts. The control plane verifies the signature (`evidence_signing_key`, shared by both services) and that the run belongs to the workspace's task, then stores it in `test_runs` with its output artifacts.
- **Fresh suites:** by default a suite first removes the gitignored files (in the sandbox) and re-runs the profile's install, and the record says `freshInstall: true`. Send `{"suite": "unit", "fresh": false}` to skip that.

#### Quotas and recovery

- **Sandbox limits** (executor env): `SANDBOX_CAPACITY` (4 containers and concurrent commands), `SANDBOX_MAX_PER_PROJECT` (2), `SANDBOX_MEMORY_BUDGET_MB` (16384), `SANDBOX_CPU_BUDGET` (8). Idle sandboxes are evicted to make room; otherwise an exec gets 429 `SANDBOX_BUSY` with `Retry-After`.
- **Disk:** at `DISK_WATERMARK_PCT` (85) of the data volume, provisioning answers 507 and waits; `/v1/health` turns `degraded` and the audit log gets `executor.disk_watermark`. GC (`GC_INTERVAL_SECONDS`) cleans `tmp/`, prunes mirrors and evicts the least recently used package caches down to `DISK_GC_TARGET_PCT` (75).
- **Restarts:** a restarted executor removes every sandbox container left by its previous run, then reconciles with the control plane every `RECONCILE_INTERVAL_SECONDS` (300). A worktree the control plane no longer knows is deleted only if it has nothing unpushed and no changes; otherwise it is kept and listed in the `workspace.reconciled` audit event. After a Docker restart, stopped sandboxes are removed and recreated on the next command. Run one executor per Docker daemon.

#### Developer runs and evals (M3e)

- **Developer runs:** once an assigned task's workspace is READY, the backend, frontend, AI or DevOps developer gets one `implementation` run. It works through the workspace tools its capabilities allow (`ws_read_file` … `ws_git_commit`, `qa_run_suite`). Then the platform checks the branch itself: a commit ahead of base, a clean worktree, and every profile suite passing, freshly installed, on the current head. If that holds, the task moves to IMPLEMENTATION_COMPLETE. If not, the run tells the model what is missing (twice at most), then the task goes BLOCKED for you to unblock. The report's head and test runs are always the verified ones.
- **Docker down:** while the executor reports Docker down, runs that need a sandbox wait in QUEUED (`run.deferred` in the audit log) and start once it is back.
- **Evals:** `agents/evals/<agent>/<item>/` pairs a fixture repository with a task and a hidden grader. Run one against a live stack with `E2E_EMAIL=… E2E_PASSWORD=… node scripts/eval-developer.mjs --item agents/evals/backend-developer/nest-farewell --project <compose project>`; `--check` only validates the files. To exercise the plumbing without an API key, start `agent-runtime` with `LLM_FAKE_SCRIPT` pointing at the item's `solution.json` (a scripted model, test use only).

### GitHub App (M4)

Aether reaches GitHub only through a GitHub App you register yourself; [docs/github-app.md](docs/github-app.md) walks through it. In short:

1. Create the App from `infra/github/app-manifest.json`.
2. Save its private key as `infra/compose/secrets/github_app_private_key`.
3. Copy `infra/compose/secrets/github_webhook_secret` into the App's webhook settings.
4. Set `GITHUB_APP_ID` and `GITHUB_APP_SLUG`, then run `make up`.

Install the App on selected repositories and give each default branch a ruleset that requires a pull request with one approval. Then connect and enable the repositories from the API.

When a developer task on a GitHub repository is complete, Aether pushes its branch and opens the pull request itself (M4b); merging stays with you. Aether follows each pull request by webhook or a one-minute poll: new commits send reviewed work back to review, and your merge closes the task (M4c). Each pull request head gets a Code Reviewer run: its review is posted to GitHub (never as an approval), changes go back to the same developer, and a third round of changes escalates to you (M5a). An approved pull request then goes to a QA Engineer run, which must back every verdict with signed test runs; each bug it finds is re-run by a script to confirm it reproduces before it goes back to the developer, and a third QA failure escalates to you (M5b). A pull request that touches security-sensitive code (auth, crypto, permissions, secrets, dependencies, containers, CI, infrastructure) also gets a Security Engineer run: the executor scans the committed head with gitleaks, semgrep and osv-scanner and signs each result, and any open CRITICAL or HIGH finding from those scans blocks approval, whatever the agent says (M5c). Work that passed QA then asks you for a merge approval bound to the reviewed commit, showing the review, QA and security evidence, its cost and its risks: you approve with a TOTP code (a new commit makes the approval void) and merge on GitHub, or reject with a note that goes back to the developer. Only you can close a security finding, as a false positive or an accepted risk, and that decision carries to later scans of the same finding (M5d). An end-to-end test now walks one fixture repository from requirement to that merge approval request, and a Code Reviewer eval of 25 seeded pull requests (`agents/evals/code-reviewer`) caught 19 of the 20 seeded critical defects (the bar is 95%) and approved none of them (M5e).

The dashboard opens on an overview: active and blocked tasks, running agents, pending approvals and this month's spend. Agents lists every agent with its versions, prompt, recent runs and eval results (`node dist/cli.js import-eval --file <eval output>` records a run), and Costs breaks LLM spend down by day, project, agent or model for any period (M6a). A task's page shows its whole timeline (state changes, agent runs, handoffs and escalations, pull request events, reviews, QA and approvals), and each pull request has a page with its evidence chain at the current head, its reviews and findings, and its diff. Projects gain Pull requests, Security and Communication tabs; QA reports and test runs have their own pages (M6b). Runs and whole projects can be paused, resumed and cancelled from the dashboard; a paused project stops its running agents at their next heartbeat and starts nothing new until it is resumed. A run's tool calls open to show their outcome and redacted output, test logs download from their test run, failed jobs wait on the Dead letters page to be retried or set aside with a note, the Settings page shows the deployment's configuration (secrets only as set or not set) and its model prices, and a project's Repositories tab enables, disables and re-verifies its repositories (M6c). Every API response is checked for secrets, both in an integration test that calls every route and in the browser tests; Markdown written by agents renders inert under a strict content security policy; the core screens pass axe accessibility checks; and the live run view shows each event within 2 seconds (M6d, which completes M6).

Production readiness (M7) starts with a security assessment: `docs/security/threat-controls.yaml` links every threat-model control to the tests that prove it, or to a risk the PO accepts, and an automated pentest of the dashboard, the session and the API gateway runs on every pull request (`docs/security/pentest-2026-12.md`). The audit chain is now verified every day (M7a). The platform backs itself up every 15 minutes and is restored onto a fresh machine in CI on every pull request; old run events and artifacts are removed after 90 days (M7b, `docs/runbooks/backup-restore.md`). Tasks and projects have budgets ($25 per task and $300 per project per month by default); work stops for the PO when one runs out (`docs/runbooks/budgets.md`). The whole test suite, failure injection included (`docs/testing/resilience.yaml`), runs every night, and a "Quality metrics" screen shows completion, rejection and failure rates (M7c). Every platform secret can be rotated with one script, and CI rotates them all on a live stack on every pull request (M7d, `docs/runbooks/secret-rotation.md`). Every third-party image is pinned by digest, every global tool installs from a lockfile, and Renovate proposes updates as pull requests for you to review. CI writes an SBOM of each image and blocks on fixable HIGH or CRITICAL vulnerabilities (`docs/security/vuln-triage.yaml`), and measures a performance baseline. A `v*` tag drafts a release with the SBOMs attached, for you to publish (M7e, `docs/runbooks/release.md`, `docs/runbooks/incident.md`).

Without an App, everything else works as before: repositories are local and the GitHub routes answer 503.

## Test

```sh
make test               # unit tests: TS + Python
make test-integration   # Testcontainers (Postgres + Redis) + the real Python runtime; needs Docker
make lint typecheck codegen-check
# sandbox checks against a real daemon, through a docker-socket-proxy published on 127.0.0.1:23750 (see the CI job executor-docker)
DOCKER_HOST=tcp://127.0.0.1:23750 uv run pytest -m docker services/executor
# plus the install-phase checks, with an egress proxy container (aether/egress-proxy:dev) whose admin port is on 127.0.0.1:23129
DOCKER_HOST=tcp://127.0.0.1:23750 EGRESS_TEST_ADMIN_URL=http://127.0.0.1:23129 EGRESS_TEST_ADMIN_TOKEN=<its token> \
  EGRESS_TEST_CONTAINER=<its container name> uv run pytest -m docker services/executor
```
