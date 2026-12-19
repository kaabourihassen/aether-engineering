-- Milestone 1 — Foundation (blueprint 08). Forward-only. Applied by the migrator as the DB owner role.
-- Later milestones add projects, tasks, agents, GitHub, quality and memory tables.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;

-- Least-privilege application role. The migrator sets its LOGIN password from a Docker secret.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aether_app') THEN
    CREATE ROLE aether_app NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO aether_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aether_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO aether_app;

-- ───────────── Identity ─────────────
CREATE TABLE users (
  id uuid PRIMARY KEY,
  email citext UNIQUE NOT NULL,
  display_name text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner', 'maintainer', 'viewer')),
  password_hash text NOT NULL,
  totp_secret_enc bytea,
  totp_enabled_at timestamptz,
  disabled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  token_hash bytea UNIQUE NOT NULL,
  csrf_token text NOT NULL,
  ip inet,
  user_agent text,
  mfa_verified_at timestamptz,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX user_sessions_user_idx ON user_sessions (user_id);

-- ───────────── Agent runs ─────────────
CREATE TABLE agent_runs (
  id uuid PRIMARY KEY,
  root_run_id uuid NOT NULL,
  parent_run_id uuid REFERENCES agent_runs(id),
  project_id uuid,
  task_id uuid,
  agent_key text NOT NULL,
  agent_version text NOT NULL,
  prompt_sha256 text NOT NULL,
  output_schema text NOT NULL,
  model_policy jsonb NOT NULL,
  purpose text NOT NULL,
  attempt int NOT NULL DEFAULT 1,
  max_attempts int NOT NULL,
  resume_from_checkpoint boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK (status IN ('QUEUED','CLAIMED','RUNNING','PAUSED','SUCCEEDED','FAILED','NEEDS_HUMAN','BLOCKED','CANCELLED','LOST')),
  directive text NOT NULL DEFAULT 'continue' CHECK (directive IN ('continue','pause','cancel')),
  input jsonb NOT NULL,
  output jsonb,
  error jsonb,
  handoffs jsonb NOT NULL DEFAULT '[]',
  escalations jsonb NOT NULL DEFAULT '[]',
  limits jsonb NOT NULL,
  allowed_tools text[] NOT NULL DEFAULT '{}',
  worker_id text,
  lease_expires_at timestamptz,
  heartbeat_count int NOT NULL DEFAULT 0,
  last_step int NOT NULL DEFAULT 0,
  infra_failures int NOT NULL DEFAULT 0,
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  cached_tokens bigint NOT NULL DEFAULT 0,
  cost_usd numeric(12,4) NOT NULL DEFAULT 0,
  llm_calls int NOT NULL DEFAULT 0,
  tool_calls int NOT NULL DEFAULT 0,
  duration_ms bigint NOT NULL DEFAULT 0,
  traceparent text,
  idempotency_key text UNIQUE NOT NULL,
  request_hash text,
  created_by jsonb NOT NULL,
  queued_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 0
);
CREATE INDEX agent_runs_active_idx ON agent_runs (status, lease_expires_at) WHERE status IN ('CLAIMED','RUNNING');
CREATE INDEX agent_runs_root_idx ON agent_runs (root_run_id, attempt);
CREATE INDEX agent_runs_queued_at_idx ON agent_runs (queued_at DESC);

CREATE TABLE run_events (
  run_id uuid NOT NULL REFERENCES agent_runs(id),
  id uuid NOT NULL,
  step int NOT NULL,
  type text NOT NULL,
  payload jsonb NOT NULL,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, id)
);
CREATE INDEX run_events_run_time_idx ON run_events (run_id, occurred_at);

-- ───────────── Reliability ─────────────
CREATE TABLE outbox_events (
  id uuid PRIMARY KEY,
  type text NOT NULL,
  destination text NOT NULL,
  payload jsonb NOT NULL,
  available_at timestamptz NOT NULL DEFAULT now(),
  dispatched_at timestamptz,
  attempts int NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_pending_idx ON outbox_events (available_at) WHERE dispatched_at IS NULL;

CREATE TABLE dead_letters (
  id uuid PRIMARY KEY,
  queue text NOT NULL,
  job_id text NOT NULL,
  payload jsonb NOT NULL,
  error text NOT NULL,
  attempts int NOT NULL,
  resolved_at timestamptz,
  resolution text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE worker_heartbeats (
  worker_id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('agent_runtime','executor')),
  version text NOT NULL,
  capacity int NOT NULL,
  in_flight int NOT NULL,
  meta jsonb,
  last_seen_at timestamptz NOT NULL
);

-- ───────────── Audit (append-only, hash-chained) ─────────────
CREATE SCHEMA audit;
CREATE TABLE audit.events (
  seq bigserial PRIMARY KEY,
  id uuid UNIQUE NOT NULL,
  occurred_at timestamptz NOT NULL,
  actor jsonb NOT NULL,
  action text NOT NULL,
  project_id uuid,
  subject_type text,
  subject_id text,
  data jsonb NOT NULL,
  trace_id text,
  prev_hash bytea NOT NULL,
  hash bytea NOT NULL
);
CREATE INDEX audit_events_subject_idx ON audit.events (subject_type, subject_id);
CREATE INDEX audit_events_action_idx ON audit.events (action, occurred_at);

CREATE FUNCTION audit.forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit.events is append-only (% rejected)', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER audit_events_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON audit.events
  FOR EACH STATEMENT EXECUTE FUNCTION audit.forbid_mutation();

-- Grants: app role may read/write platform tables, but only INSERT + SELECT on the audit log.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO aether_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO aether_app;
GRANT USAGE ON SCHEMA audit TO aether_app;
GRANT SELECT, INSERT ON audit.events TO aether_app;
GRANT USAGE ON SEQUENCE audit.events_seq_seq TO aether_app;
