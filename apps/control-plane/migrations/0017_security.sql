-- M5c (IN-102, IN-103): signed scanner runs, security findings (doc 08 "Quality"), and which PR head needs a
-- security review.

CREATE TABLE scanner_runs (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  run_id uuid NOT NULL REFERENCES agent_runs(id),
  head_sha text NOT NULL,
  scanner text NOT NULL CHECK (scanner IN ('gitleaks', 'semgrep', 'osv-scanner')),
  version text NOT NULL,
  exit_code int,
  status text NOT NULL CHECK (status IN ('ok', 'failed', 'unavailable')),
  findings jsonb NOT NULL,
  report_artifact_id uuid NOT NULL REFERENCES artifacts(id),
  duration_ms int NOT NULL,
  executor_signature text NOT NULL,
  record jsonb NOT NULL,
  started_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX scanner_runs_run ON scanner_runs (run_id, head_sha);

CREATE TABLE security_findings (
  id uuid PRIMARY KEY,
  review_id uuid REFERENCES reviews(id),
  repository_id uuid NOT NULL REFERENCES repositories(id),
  head_sha text NOT NULL,
  source text NOT NULL CHECK (source IN ('scanner', 'manual')),
  scanner text,
  scanner_run_id uuid REFERENCES scanner_runs(id),
  cwe text,
  severity text NOT NULL CHECK (severity IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')),
  file text,
  line int,
  title text NOT NULL,
  details jsonb NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'fixed', 'false_positive', 'accepted_risk')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX security_findings_review ON security_findings (review_id);

-- IN-103: the head the review job classified as security-sensitive, and why. Another head needs its own decision.
ALTER TABLE pull_requests ADD COLUMN security_sha text, ADD COLUMN security_reasons jsonb;
