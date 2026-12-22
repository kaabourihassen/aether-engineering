-- M3c: executor-signed test evidence (doc 08 artifacts/test_runs, doc 11 §8, TH6).

CREATE TABLE artifacts (
  id uuid PRIMARY KEY,
  project_id uuid REFERENCES projects(id),
  run_id uuid REFERENCES agent_runs(id),
  kind text NOT NULL,
  media_type text NOT NULL,
  size_bytes bigint NOT NULL,
  sha256 text NOT NULL,
  storage_path text NOT NULL,             -- relative to the aether-data volume (content-addressed by sha256)
  redacted boolean NOT NULL DEFAULT false,
  retention_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX artifacts_run_idx ON artifacts (run_id);

CREATE TABLE test_runs (
  id uuid PRIMARY KEY,                    -- the record's id, chosen by the executor (replays are idempotent)
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  run_id uuid NOT NULL REFERENCES agent_runs(id),
  head_sha text NOT NULL,
  suite text NOT NULL,
  argv text[] NOT NULL,
  sandbox_image text NOT NULL,
  exit_code int,
  passed int,
  failed int,
  skipped int,
  duration_ms int NOT NULL,
  stdout_artifact_id uuid REFERENCES artifacts(id),
  stderr_artifact_id uuid REFERENCES artifacts(id),
  junit_artifact_id uuid REFERENCES artifacts(id),
  executor_signature text NOT NULL,
  started_at timestamptz NOT NULL,
  -- M3c: a timed-out, dirty or scripts-changed run is stored but flagged; dirty runs are not acceptable evidence.
  timed_out boolean NOT NULL,
  dirty boolean NOT NULL,
  scripts_changed boolean NOT NULL,
  record jsonb NOT NULL,                  -- the signed record exactly as received
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX test_runs_sha_idx ON test_runs (workspace_id, head_sha);
