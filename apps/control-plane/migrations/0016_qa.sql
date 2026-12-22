-- M5b (IN-94): QA reports of a pull request at a head SHA, and the bug reports they file (doc 08 "Quality").

CREATE TABLE qa_reports (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES tasks(id),
  pull_request_id uuid NOT NULL REFERENCES pull_requests(id),
  run_id uuid NOT NULL REFERENCES agent_runs(id),
  head_sha text NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('PASSED', 'FAILED')),
  report jsonb NOT NULL,
  -- Computed by the platform from signed test runs (doc 12 T13), never taken from the agent.
  all_criteria_verified boolean NOT NULL,
  stale boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX qa_reports_task ON qa_reports (task_id, created_at);

CREATE TABLE bug_reports (
  id uuid PRIMARY KEY,
  qa_report_id uuid NOT NULL REFERENCES qa_reports(id),
  task_id uuid NOT NULL REFERENCES tasks(id),
  title text NOT NULL,
  severity text NOT NULL,
  body jsonb NOT NULL,
  test_run_id uuid REFERENCES test_runs(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'fixed', 'verified', 'wont_fix')),
  -- IN-97: the scripted re-run of the bug's failing suite and whether it failed again (NULL until it ran).
  reproduction_run_id uuid REFERENCES agent_runs(id),
  reproduction_test_run_id uuid REFERENCES test_runs(id),
  reproduced boolean,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bug_reports_qa_report ON bug_reports (qa_report_id);
