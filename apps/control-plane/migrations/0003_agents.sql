-- 0003 — M2b agent registry + LLM accounting: agents, prompt_versions, agent_versions, assignments,
-- llm_calls, model_prices. Source: docs/blueprint/08-database-schema.md §2.
-- Deviations: role_class adds 'system' (internal echo test agent, IN-18); llm_calls adds event_id (idempotent
-- ingestion) and cache_write_tokens (IN-19 cost formula).

-- ───────────── Agents ─────────────
CREATE TABLE agents (
  id uuid PRIMARY KEY,
  key text UNIQUE NOT NULL,
  display_name text NOT NULL,
  role_class text NOT NULL CHECK (role_class IN ('management','developer','reviewer','qa','security','release','system')),
  enabled boolean NOT NULL DEFAULT true,
  active_version_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE prompt_versions (
  id uuid PRIMARY KEY,
  agent_id uuid REFERENCES agents(id),   -- null = constitution
  version text NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agent_id, version)
);
CREATE UNIQUE INDEX prompt_versions_constitution_uq ON prompt_versions (version) WHERE agent_id IS NULL;

CREATE TABLE agent_versions (
  id uuid PRIMARY KEY,
  agent_id uuid NOT NULL REFERENCES agents(id),
  version text NOT NULL,
  definition jsonb NOT NULL,
  prompt_version_id uuid NOT NULL REFERENCES prompt_versions(id),
  published_at timestamptz NOT NULL DEFAULT now(),
  published_by uuid REFERENCES users(id),
  UNIQUE (agent_id, version)
);
ALTER TABLE agents ADD CONSTRAINT agents_active_version_fk FOREIGN KEY (active_version_id) REFERENCES agent_versions(id);
REVOKE UPDATE, DELETE ON prompt_versions, agent_versions FROM aether_app;

ALTER TABLE agent_runs ADD COLUMN agent_version_id uuid REFERENCES agent_versions(id);

-- ───────────── Assignments ─────────────
CREATE TABLE assignments (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES tasks(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  role text NOT NULL CHECK (role IN ('author','reviewer','qa','security','planner')),
  assigned_by jsonb NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_active_author ON assignments (task_id) WHERE role = 'author' AND active;
CREATE INDEX assignments_task_idx ON assignments (task_id) WHERE active;

-- ───────────── LLM accounting ─────────────
CREATE TABLE llm_calls (
  id uuid PRIMARY KEY,
  event_id uuid UNIQUE NOT NULL,
  run_id uuid NOT NULL REFERENCES agent_runs(id),
  step int NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  input_tokens int NOT NULL,
  output_tokens int NOT NULL,
  cached_tokens int NOT NULL DEFAULT 0,
  cache_write_tokens int NOT NULL DEFAULT 0,
  cost_usd numeric(12,6) NOT NULL,
  latency_ms int NOT NULL,
  stop_reason text,
  error text,
  occurred_at timestamptz NOT NULL
);
CREATE INDEX llm_calls_run_idx ON llm_calls (run_id, step);
REVOKE UPDATE, DELETE ON llm_calls FROM aether_app;

CREATE TABLE model_prices (
  provider text,
  model text,
  effective_from date,
  input_per_mtok numeric(10,4) NOT NULL,
  output_per_mtok numeric(10,4) NOT NULL,
  cached_input_per_mtok numeric(10,4),
  PRIMARY KEY (provider, model, effective_from)
);
-- Seed rates as data (U-01: never hard-coded in code). The PO maintains them via PUT /settings/model-prices.
INSERT INTO model_prices (provider, model, effective_from, input_per_mtok, output_per_mtok, cached_input_per_mtok) VALUES
  ('anthropic', 'claude-opus-5-5',   '2026-12-01', 4.0000, 20.0000, 0.2000),
  ('anthropic', 'claude-sonnet-5-5', '2026-12-01', 2.0000, 10.0000, 0.1000),
  ('anthropic', 'claude-haiku-5-5',  '2026-12-01', 0.1000,  0.5000, 0.0100);
