-- M4b (IN-79): pull requests opened by the platform and the commits pushed to them (doc 08).

CREATE TABLE pull_requests (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES tasks(id),
  repository_id uuid NOT NULL REFERENCES repositories(id),
  number int NOT NULL,
  github_node_id text NOT NULL,
  url text NOT NULL,
  title text NOT NULL,
  head_branch text NOT NULL,
  base_branch text NOT NULL,
  head_sha text NOT NULL,
  base_sha text NOT NULL,
  state text NOT NULL CHECK (state IN ('open', 'closed', 'merged')),
  draft boolean NOT NULL DEFAULT false,
  author_agent_id uuid NOT NULL REFERENCES agents(id),
  body_sha256 text,
  merged_sha text,
  merged_by_login text,
  merged_at timestamptz,
  last_synced_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (repository_id, number)
);
CREATE INDEX pull_requests_task ON pull_requests (task_id, state);

CREATE TABLE pr_commits (
  pull_request_id uuid REFERENCES pull_requests(id),
  sha text,
  run_id uuid REFERENCES agent_runs(id),
  pushed_at timestamptz NOT NULL,
  PRIMARY KEY (pull_request_id, sha)
);
