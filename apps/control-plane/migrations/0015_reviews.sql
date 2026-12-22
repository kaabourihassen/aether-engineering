-- M5a (IN-87): reviews of a pull request at a head SHA, and their findings (doc 08 "Quality").

CREATE TABLE reviews (
  id uuid PRIMARY KEY,
  pull_request_id uuid NOT NULL REFERENCES pull_requests(id),
  run_id uuid NOT NULL REFERENCES agent_runs(id),
  reviewer_agent_id uuid NOT NULL REFERENCES agents(id),
  kind text NOT NULL CHECK (kind IN ('code', 'security')),
  head_sha text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('APPROVED', 'APPROVED_WITH_COMMENTS', 'CHANGES_REQUESTED', 'REJECTED', 'PASS', 'PASS_WITH_FINDINGS', 'BLOCK')),
  summary text NOT NULL,
  report jsonb NOT NULL,
  github_review_id bigint,
  stale boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reviews_pr ON reviews (pull_request_id, created_at);

CREATE TABLE review_findings (
  id uuid PRIMARY KEY,
  review_id uuid NOT NULL REFERENCES reviews(id),
  severity text NOT NULL,
  category text NOT NULL,
  file text,
  line int,
  title text NOT NULL,
  rationale text NOT NULL,
  suggestion text,
  blocking boolean NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'fixed', 'disputed', 'accepted_risk', 'false_positive')),
  resolved_in_sha text,
  resolution_note text
);
CREATE INDEX review_findings_review ON review_findings (review_id);
