-- M6a (IN-114): eval results per agent version, imported from an eval runner's --out file by the operator CLI.

CREATE TABLE agent_eval_results (
  id uuid PRIMARY KEY,
  agent_key text NOT NULL,
  agent_version text NOT NULL,
  prompt_sha256 text NOT NULL,
  provider text NOT NULL,
  suite text NOT NULL,
  passed boolean NOT NULL,
  summary jsonb NOT NULL,
  results jsonb NOT NULL,
  ran_at timestamptz NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_eval_results_agent ON agent_eval_results (agent_key, ran_at DESC);
REVOKE UPDATE, DELETE ON agent_eval_results FROM aether_app;
