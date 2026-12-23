# 08 — Database Schema (PostgreSQL 16 + pgvector)

## 1. Conventions

- Primary keys are `uuid` v7, generated in the application, so they are time-ordered and index-friendly.
- Every table has `created_at timestamptz not null default now()`. Mutable tables also have `updated_at` and `version int` (optimistic locking).
- Enums are Postgres enums for stable state sets (`task_status`). Values that will grow (e.g. tool names) are `text` + check constraints.
- Schemas:
  - `public`: platform data, owned by role `aether_app`.
  - `runtime_checkpoints`: LangGraph checkpoints, owned by role `aether_runtime`, which has no access to `public`.
  - `audit`: append-only. `aether_app` has INSERT + SELECT only.
- Migrations are plain SQL in `apps/control-plane/migrations`, applied forward-only. Destructive migrations require a 2-step expand/contract.

## 2. DDL

```sql
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;

-- ───────────── Identity ─────────────
CREATE TABLE users (
  id uuid PRIMARY KEY,
  email citext UNIQUE NOT NULL,
  display_name text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner','maintainer','viewer')),
  password_hash text,                       -- argon2id; null when using external IdP
  totp_secret_enc bytea,                    -- encrypted with app KEK
  disabled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_sessions (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id),
  token_hash bytea UNIQUE NOT NULL, csrf_secret bytea NOT NULL,
  ip inet, user_agent text, expires_at timestamptz NOT NULL, revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE service_identities (           -- runtime workers, executor
  id uuid PRIMARY KEY, name text UNIQUE NOT NULL,
  kind text NOT NULL CHECK (kind IN ('agent_runtime','executor')),
  token_hash bytea NOT NULL, scopes text[] NOT NULL, revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ───────────── Projects & repositories ─────────────
CREATE TABLE projects (
  id uuid PRIMARY KEY, key text UNIQUE NOT NULL CHECK (key ~ '^[A-Z][A-Z0-9]{1,9}$'),
  name text NOT NULL, description text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','archived')),
  task_seq int NOT NULL DEFAULT 0,          -- for task keys AE-1, AE-2…
  budget_usd_monthly numeric(12,2), budget_usd_per_task numeric(12,2),
  settings jsonb NOT NULL DEFAULT '{}',
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 0
);

CREATE TABLE github_installations (
  id uuid PRIMARY KEY, installation_id bigint UNIQUE NOT NULL,
  account_login text NOT NULL, account_type text NOT NULL,
  permissions jsonb NOT NULL, suspended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE repositories (
  id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id),
  installation_id uuid NOT NULL REFERENCES github_installations(id),
  github_repo_id bigint NOT NULL, full_name text NOT NULL, default_branch text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,   -- explicit PO enablement
  protected_branches text[] NOT NULL DEFAULT '{}',
  branch_protection_verified_at timestamptz,
  execution_profile jsonb NOT NULL,          -- sandbox image, install/build/test suites, allowed commands, egress allowlist
  sensitive_paths text[] NOT NULL DEFAULT '{}',  -- trigger security review
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 0,
  UNIQUE (project_id, github_repo_id)
);

CREATE TABLE requirement_documents (
  id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id),
  revision int NOT NULL, title text NOT NULL, body_md text NOT NULL,
  status text NOT NULL CHECK (status IN ('draft','submitted','approved','superseded')),
  approval_id uuid, created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, revision)
);

-- ───────────── Agents ─────────────
CREATE TABLE agents (
  id uuid PRIMARY KEY, key text UNIQUE NOT NULL, display_name text NOT NULL,
  role_class text NOT NULL,                 -- management | developer | reviewer | qa | security | release
  enabled boolean NOT NULL DEFAULT true, active_version_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE prompt_versions (
  id uuid PRIMARY KEY, agent_id uuid REFERENCES agents(id),   -- null = constitution
  version text NOT NULL, sha256 text NOT NULL, body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (agent_id, version)
);

CREATE TABLE agent_versions (
  id uuid PRIMARY KEY, agent_id uuid NOT NULL REFERENCES agents(id),
  version text NOT NULL, definition jsonb NOT NULL,            -- full YAML as JSON (tools, limits, model policy, activation)
  prompt_version_id uuid NOT NULL REFERENCES prompt_versions(id),
  published_at timestamptz NOT NULL DEFAULT now(), published_by uuid REFERENCES users(id),
  UNIQUE (agent_id, version)
);

CREATE TABLE project_agent_overrides (
  project_id uuid REFERENCES projects(id), agent_id uuid REFERENCES agents(id),
  enabled boolean, pinned_version_id uuid REFERENCES agent_versions(id), limits jsonb,
  PRIMARY KEY (project_id, agent_id)
);

-- ───────────── Tasks ─────────────
CREATE TYPE task_status AS ENUM (
  'CREATED','PLANNING','READY','ASSIGNED','IN_PROGRESS','IMPLEMENTATION_COMPLETE','PR_OPEN',
  'IN_REVIEW','REVIEW_APPROVED','QA_IN_PROGRESS','QA_PASSED','AWAITING_HUMAN_APPROVAL','MERGED','DONE',
  'BLOCKED','CHANGES_REQUESTED','QA_FAILED','REJECTED','CANCELLED','FAILED');

CREATE TABLE tasks (
  id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id),
  key text NOT NULL,                        -- AE-142
  kind text NOT NULL CHECK (kind IN ('epic','story','task')),
  type text CHECK (type IN ('feature','bugfix','infrastructure')),   -- tasks only
  parent_id uuid REFERENCES tasks(id),
  title text NOT NULL, description text NOT NULL DEFAULT '',
  priority text NOT NULL DEFAULT 'P2' CHECK (priority IN ('P0','P1','P2','P3')),
  required_role text CHECK (required_role IN ('backend','frontend','ai','devops')),
  repository_id uuid REFERENCES repositories(id),
  status task_status NOT NULL DEFAULT 'CREATED',
  status_before_block task_status,
  blocked_reason text,
  review_cycles int NOT NULL DEFAULT 0, qa_cycles int NOT NULL DEFAULT 0,
  spec jsonb NOT NULL DEFAULT '{}',          -- likelyPaths, contractRefs, testExpectations…
  plan_approval_id uuid,
  created_by_actor jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 0,
  UNIQUE (project_id, key)
);
CREATE INDEX tasks_board_idx ON tasks (project_id, status, priority);
CREATE INDEX tasks_parent_idx ON tasks (parent_id);

CREATE TABLE acceptance_criteria (
  id uuid PRIMARY KEY, task_id uuid NOT NULL REFERENCES tasks(id),
  ref text NOT NULL, text text NOT NULL, position int NOT NULL,
  UNIQUE (task_id, ref)
);

CREATE TABLE task_dependencies (
  task_id uuid NOT NULL REFERENCES tasks(id), depends_on_id uuid NOT NULL REFERENCES tasks(id),
  kind text NOT NULL DEFAULT 'finish_to_start',
  PRIMARY KEY (task_id, depends_on_id), CHECK (task_id <> depends_on_id)
);                                           -- cycle detection enforced in application (recursive CTE check in tx)

CREATE TABLE task_transitions (
  id uuid PRIMARY KEY, task_id uuid NOT NULL REFERENCES tasks(id),
  from_status task_status NOT NULL, to_status task_status NOT NULL,
  actor jsonb NOT NULL, reason text, evidence jsonb NOT NULL DEFAULT '[]',
  run_id uuid, task_version int NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX task_transitions_task_idx ON task_transitions (task_id, occurred_at);

CREATE TABLE assignments (
  id uuid PRIMARY KEY, task_id uuid NOT NULL REFERENCES tasks(id),
  agent_id uuid NOT NULL REFERENCES agents(id), role text NOT NULL CHECK (role IN ('author','reviewer','qa','security','planner')),
  assigned_by jsonb NOT NULL, active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_active_author ON assignments (task_id) WHERE role = 'author' AND active;

-- ───────────── Runs ─────────────
CREATE TABLE agent_runs (
  id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id), task_id uuid REFERENCES tasks(id),
  agent_version_id uuid NOT NULL REFERENCES agent_versions(id), prompt_sha256 text NOT NULL,
  purpose text NOT NULL, attempt int NOT NULL DEFAULT 1, parent_run_id uuid REFERENCES agent_runs(id),
  status text NOT NULL CHECK (status IN ('QUEUED','CLAIMED','RUNNING','PAUSED','SUCCEEDED','FAILED','NEEDS_HUMAN','BLOCKED','CANCELLED','LOST')),
  input jsonb NOT NULL, output jsonb, output_schema text, error jsonb,
  workspace_id uuid, worker_id text, lease_expires_at timestamptz,
  model_primary text, limits jsonb NOT NULL,
  input_tokens bigint NOT NULL DEFAULT 0, output_tokens bigint NOT NULL DEFAULT 0, cached_tokens bigint NOT NULL DEFAULT 0,
  cost_usd numeric(12,4) NOT NULL DEFAULT 0, llm_calls int NOT NULL DEFAULT 0, tool_calls int NOT NULL DEFAULT 0,
  trace_id text, langfuse_trace_id text, idempotency_key text UNIQUE NOT NULL,
  queued_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, finished_at timestamptz
);
CREATE INDEX agent_runs_active_idx ON agent_runs (status, lease_expires_at) WHERE status IN ('CLAIMED','RUNNING');
CREATE INDEX agent_runs_task_idx ON agent_runs (task_id, queued_at);

CREATE TABLE run_events (                    -- high volume; partitioned by month on occurred_at (M7b, IN-121)
  id uuid PRIMARY KEY, run_id uuid NOT NULL REFERENCES agent_runs(id),
  step int NOT NULL, type text NOT NULL, payload jsonb NOT NULL, occurred_at timestamptz NOT NULL
);
CREATE INDEX run_events_run_idx ON run_events (run_id, occurred_at);

CREATE TABLE llm_calls (
  id uuid PRIMARY KEY, run_id uuid NOT NULL REFERENCES agent_runs(id), step int NOT NULL,
  provider text NOT NULL, model text NOT NULL,
  input_tokens int NOT NULL, output_tokens int NOT NULL, cached_tokens int NOT NULL DEFAULT 0,
  cost_usd numeric(12,6) NOT NULL, latency_ms int NOT NULL, stop_reason text, error text,
  occurred_at timestamptz NOT NULL
);

CREATE TABLE tool_calls (
  id uuid PRIMARY KEY, run_id uuid NOT NULL REFERENCES agent_runs(id), step int NOT NULL,
  tool text NOT NULL, executed_by text NOT NULL CHECK (executed_by IN ('control_plane','executor')),
  input jsonb NOT NULL, output jsonb, ok boolean, error_code text, duration_ms int,
  idempotency_key text UNIQUE NOT NULL, policy_decision text NOT NULL,   -- allowed | denied:<reason>
  occurred_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE model_prices (                   -- maintained by PO; used for cost estimates
  provider text, model text, effective_from date,
  input_per_mtok numeric(10,4) NOT NULL, output_per_mtok numeric(10,4) NOT NULL, cached_input_per_mtok numeric(10,4),
  PRIMARY KEY (provider, model, effective_from)
);

-- ───────────── Workspaces ─────────────
CREATE TABLE workspaces (
  id uuid PRIMARY KEY, task_id uuid NOT NULL REFERENCES tasks(id), repository_id uuid NOT NULL REFERENCES repositories(id),
  mode text NOT NULL CHECK (mode IN ('write','read_only')),
  branch text NOT NULL, base_sha text NOT NULL, head_sha text,
  host_path text NOT NULL, sandbox_image text NOT NULL, container_id text,
  status text NOT NULL CHECK (status IN ('PROVISIONING','READY','IN_USE','SUSPENDED','TEARING_DOWN','DELETED','ERROR')),
  last_used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_write_ws_per_task ON workspaces (task_id) WHERE mode = 'write' AND status <> 'DELETED';

-- ───────────── GitHub PRs ─────────────
CREATE TABLE pull_requests (
  id uuid PRIMARY KEY, task_id uuid NOT NULL REFERENCES tasks(id), repository_id uuid NOT NULL REFERENCES repositories(id),
  number int NOT NULL, github_node_id text NOT NULL, url text NOT NULL,
  head_branch text NOT NULL, base_branch text NOT NULL, head_sha text NOT NULL, base_sha text NOT NULL,
  state text NOT NULL CHECK (state IN ('open','closed','merged')), draft boolean NOT NULL DEFAULT false,
  author_agent_id uuid NOT NULL REFERENCES agents(id),
  merged_sha text, merged_by_login text, merged_at timestamptz, last_synced_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (repository_id, number)
);

CREATE TABLE pr_commits (
  pull_request_id uuid REFERENCES pull_requests(id), sha text, run_id uuid REFERENCES agent_runs(id),
  pushed_at timestamptz NOT NULL, PRIMARY KEY (pull_request_id, sha)
);

CREATE TABLE webhook_deliveries (
  delivery_id text PRIMARY KEY, event text NOT NULL, action text, installation_id bigint,
  payload jsonb NOT NULL, signature_valid boolean NOT NULL,
  status text NOT NULL CHECK (status IN ('received','processed','ignored','failed')),
  received_at timestamptz NOT NULL DEFAULT now(), processed_at timestamptz, error text
);

-- ───────────── Quality ─────────────
CREATE TABLE reviews (
  id uuid PRIMARY KEY, pull_request_id uuid NOT NULL REFERENCES pull_requests(id), run_id uuid NOT NULL REFERENCES agent_runs(id),
  reviewer_agent_id uuid NOT NULL REFERENCES agents(id), kind text NOT NULL CHECK (kind IN ('code','security')),
  head_sha text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('APPROVED','APPROVED_WITH_COMMENTS','CHANGES_REQUESTED','REJECTED','PASS','PASS_WITH_FINDINGS','BLOCK')),
  summary text NOT NULL, report jsonb NOT NULL, github_review_id bigint, stale boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE review_findings (
  id uuid PRIMARY KEY, review_id uuid NOT NULL REFERENCES reviews(id),
  severity text NOT NULL, category text NOT NULL, file text, line int,
  title text NOT NULL, rationale text NOT NULL, suggestion text, blocking boolean NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','fixed','disputed','accepted_risk','false_positive')),
  resolved_in_sha text, resolution_note text
);

CREATE TABLE test_runs (
  id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces(id), run_id uuid REFERENCES agent_runs(id),
  head_sha text NOT NULL, suite text NOT NULL, argv text[] NOT NULL, sandbox_image text NOT NULL,
  exit_code int NOT NULL, passed int, failed int, skipped int, duration_ms int NOT NULL,
  stdout_artifact_id uuid, stderr_artifact_id uuid, junit_artifact_id uuid,
  executor_signature text NOT NULL, started_at timestamptz NOT NULL
);
CREATE INDEX test_runs_sha_idx ON test_runs (workspace_id, head_sha);

CREATE TABLE qa_reports (
  id uuid PRIMARY KEY, task_id uuid NOT NULL REFERENCES tasks(id), pull_request_id uuid NOT NULL REFERENCES pull_requests(id),
  run_id uuid NOT NULL REFERENCES agent_runs(id), head_sha text NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('PASSED','FAILED')), report jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE bug_reports (
  id uuid PRIMARY KEY, qa_report_id uuid NOT NULL REFERENCES qa_reports(id), task_id uuid NOT NULL REFERENCES tasks(id),
  title text NOT NULL, severity text NOT NULL, body jsonb NOT NULL, test_run_id uuid REFERENCES test_runs(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','fixed','verified','wont_fix')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE security_findings (
  id uuid PRIMARY KEY, review_id uuid REFERENCES reviews(id), repository_id uuid NOT NULL REFERENCES repositories(id),
  head_sha text NOT NULL, source text NOT NULL, scanner text, cwe text, severity text NOT NULL,
  file text, line int, title text NOT NULL, details jsonb NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','fixed','false_positive','accepted_risk')),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ───────────── Approvals ─────────────
CREATE TABLE approvals (
  id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id),
  kind text NOT NULL CHECK (kind IN ('requirements','plan','architecture','scope_change','sensitive_operation','merge','release','deployment','resume_escalated')),
  subject_type text NOT NULL, subject_id uuid NOT NULL,
  bound_sha text,                           -- for merge/release: approval valid only for this SHA
  summary text NOT NULL, details jsonb NOT NULL, evidence jsonb NOT NULL DEFAULT '[]',
  requested_by jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired','superseded')),
  decided_by uuid REFERENCES users(id), decided_at timestamptz, decision_note text, mfa_verified boolean NOT NULL DEFAULT false,
  expires_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX approvals_pending_idx ON approvals (project_id, status) WHERE status = 'pending';

-- ───────────── Releases ─────────────
CREATE TABLE releases (
  id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id), version text NOT NULL,
  status text NOT NULL CHECK (status IN ('draft','ready','approved','released','aborted')),
  notes_md text, deployment_plan jsonb, readiness jsonb, approval_id uuid REFERENCES approvals(id),
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (project_id, version)
);
CREATE TABLE release_items (
  release_id uuid REFERENCES releases(id), task_id uuid REFERENCES tasks(id), pull_request_id uuid REFERENCES pull_requests(id),
  PRIMARY KEY (release_id, task_id)
);

-- ───────────── Artifacts ─────────────
CREATE TABLE artifacts (
  id uuid PRIMARY KEY, project_id uuid REFERENCES projects(id), run_id uuid REFERENCES agent_runs(id),
  kind text NOT NULL, media_type text NOT NULL, size_bytes bigint NOT NULL,
  sha256 text NOT NULL, storage_path text NOT NULL, redacted boolean NOT NULL DEFAULT false,
  retention_until timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);

-- ───────────── Memory (pgvector) ─────────────
CREATE TABLE memory_documents (
  id uuid PRIMARY KEY,
  scope text NOT NULL CHECK (scope IN ('organization','project','task')),
  project_id uuid REFERENCES projects(id), task_id uuid REFERENCES tasks(id),
  kind text NOT NULL,                       -- standard, policy, requirement, adr, convention, architecture, handoff, review_summary, qa_summary, decision
  title text NOT NULL, body_md text NOT NULL, source jsonb NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('proposed','active','superseded','archived')),
  pinned boolean NOT NULL DEFAULT false,    -- always included (e.g. accepted ADRs)
  supersedes_id uuid REFERENCES memory_documents(id),
  content_sha256 text NOT NULL, approval_id uuid REFERENCES approvals(id),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((scope = 'organization' AND project_id IS NULL AND task_id IS NULL)
      OR (scope = 'project' AND project_id IS NOT NULL AND task_id IS NULL)
      OR (scope = 'task' AND project_id IS NOT NULL AND task_id IS NOT NULL))
);

CREATE TABLE memory_chunks (
  id uuid PRIMARY KEY, document_id uuid NOT NULL REFERENCES memory_documents(id) ON DELETE CASCADE,
  scope text NOT NULL, project_id uuid, task_id uuid,      -- denormalised for filtered ANN search
  ordinal int NOT NULL, content text NOT NULL, token_count int NOT NULL,
  embedding vector(1024) NOT NULL,          -- dimension depends on U-02
  embedding_model text NOT NULL,
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED
);
CREATE INDEX memory_chunks_hnsw ON memory_chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX memory_chunks_scope_idx ON memory_chunks (scope, project_id, task_id);
CREATE INDEX memory_chunks_tsv_idx ON memory_chunks USING gin (tsv);
-- Retrieval = hybrid: vector similarity + full-text, filtered by scope; reciprocal-rank fusion in SQL.

-- ───────────── Reliability ─────────────
CREATE TABLE outbox_events (
  id uuid PRIMARY KEY, type text NOT NULL, payload jsonb NOT NULL, destination text NOT NULL,
  available_at timestamptz NOT NULL DEFAULT now(), dispatched_at timestamptz, attempts int NOT NULL DEFAULT 0, last_error text
);
CREATE INDEX outbox_pending_idx ON outbox_events (available_at) WHERE dispatched_at IS NULL;

CREATE TABLE idempotency_keys (
  key text PRIMARY KEY, scope text NOT NULL, request_hash text NOT NULL,
  response jsonb, status text NOT NULL CHECK (status IN ('in_progress','completed')),
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL
);

CREATE TABLE dead_letters (
  id uuid PRIMARY KEY, queue text NOT NULL, job_id text NOT NULL, payload jsonb NOT NULL,
  error text NOT NULL, attempts int NOT NULL, resolved_at timestamptz, resolution text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE worker_heartbeats (
  worker_id text PRIMARY KEY, kind text NOT NULL, version text NOT NULL,
  capacity int NOT NULL, in_flight int NOT NULL, last_seen_at timestamptz NOT NULL, meta jsonb
);

-- ───────────── Audit (append-only, hash-chained) ─────────────
CREATE SCHEMA audit;
CREATE TABLE audit.events (
  seq bigserial PRIMARY KEY, id uuid UNIQUE NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor jsonb NOT NULL, action text NOT NULL,         -- e.g. task.transition, tool.git.push, approval.decide, policy.denied
  project_id uuid, subject_type text, subject_id uuid,
  data jsonb NOT NULL, trace_id text,
  prev_hash bytea NOT NULL, hash bytea NOT NULL       -- sha256(prev_hash || canonical_json(row without hash))
);
CREATE FUNCTION audit.forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit.events is append-only'; END $$;
CREATE TRIGGER audit_no_update BEFORE UPDATE OR DELETE OR TRUNCATE ON audit.events
  FOR EACH STATEMENT EXECUTE FUNCTION audit.forbid_mutation();
-- Writes are serialised with pg_advisory_xact_lock(<audit-chain-key>) to keep the chain linear.
-- A verification job recomputes the chain nightly and alerts on mismatch.
```

## 3. Entity relationships (core)

```mermaid
erDiagram
    projects ||--o{ repositories : has
    projects ||--o{ tasks : contains
    tasks ||--o{ tasks : "parent of"
    tasks ||--o{ acceptance_criteria : has
    tasks ||--o{ task_dependencies : "depends on"
    tasks ||--o{ task_transitions : history
    tasks ||--o{ assignments : has
    tasks ||--o{ agent_runs : executes
    tasks ||--o| workspaces : "write workspace"
    tasks ||--o{ pull_requests : delivers
    pull_requests ||--o{ reviews : receives
    reviews ||--o{ review_findings : lists
    workspaces ||--o{ test_runs : produces
    pull_requests ||--o{ qa_reports : validated_by
    qa_reports ||--o{ bug_reports : files
    agents ||--o{ agent_versions : versions
    agent_versions ||--o{ agent_runs : runs_as
    agent_runs ||--o{ run_events : emits
    agent_runs ||--o{ llm_calls : makes
    agent_runs ||--o{ tool_calls : makes
    projects ||--o{ approvals : requires
    memory_documents ||--o{ memory_chunks : chunked_into
```

## 4. Memory layers mapping

| Layer | `scope` | Written by | Typical `kind` | Retrieval |
|---|---|---|---|---|
| Organization | `organization` | PO (seeded from `agents/policies/`) | standard, policy, pr_template, review_checklist | Top-k by role tags + pinned |
| Project | `project` | PM/TL (via `memory.propose`, ADRs need approval), platform (requirements, repo analysis) | requirement, adr, architecture, convention, decision | Pinned ADRs + top-k hybrid |
| Task | `task` | Platform (handoffs, review/QA summaries), agents (handoff.create) | handoff, review_summary, qa_summary, decision | All recent for the task (bounded), then top-k |

The control plane enforces scope. A run's searches are constrained to `organization ∪ project(prj) ∪ task(tsk and its parent story)` taken from the capability token, whatever the request asks for.
