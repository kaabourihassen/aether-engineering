-- M4c (IN-84, IN-85): conditional-request ETags and GitHub's own update time for each pull request, and the CI check
-- suites seen on its head.

ALTER TABLE pull_requests
  ADD COLUMN etag text,
  ADD COLUMN checks_etag text,
  ADD COLUMN github_updated_at timestamptz;

CREATE TABLE pr_check_suites (
  id uuid PRIMARY KEY,
  pull_request_id uuid NOT NULL REFERENCES pull_requests(id),
  head_sha text NOT NULL,
  github_suite_id bigint NOT NULL,
  app_slug text NOT NULL,
  status text NOT NULL,
  conclusion text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (pull_request_id, github_suite_id)
);
CREATE INDEX pr_check_suites_head ON pr_check_suites (pull_request_id, head_sha);
