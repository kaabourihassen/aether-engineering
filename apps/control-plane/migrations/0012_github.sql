-- M4a (IN-72..IN-76): GitHub App installations, webhook deliveries, GitHub-sourced repositories.
-- Source: docs/blueprint/08-database-schema.md (github_installations, repositories, webhook_deliveries).

CREATE TABLE github_installations (
  id uuid PRIMARY KEY,
  installation_id bigint UNIQUE NOT NULL,
  account_login text NOT NULL,
  account_type text NOT NULL,
  permissions jsonb NOT NULL DEFAULT '{}',
  events text[] NOT NULL DEFAULT '{}',
  repository_selection text,
  suspended_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE repositories
  ADD COLUMN source text NOT NULL DEFAULT 'local' CHECK (source IN ('local', 'github')),
  ADD COLUMN protection jsonb,
  ADD COLUMN protection_override_approval_id uuid REFERENCES approvals(id),
  ADD CONSTRAINT repositories_installation_fk FOREIGN KEY (installation_id) REFERENCES github_installations(id);

CREATE UNIQUE INDEX repositories_project_github_repo ON repositories (project_id, github_repo_id) WHERE github_repo_id IS NOT NULL;

CREATE TABLE webhook_deliveries (
  delivery_id text PRIMARY KEY,
  event text NOT NULL,
  action text,
  installation_id bigint,
  payload jsonb NOT NULL,
  signature_valid boolean NOT NULL,
  status text NOT NULL CHECK (status IN ('received', 'processed', 'ignored', 'failed')),
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  error text
);
CREATE INDEX webhook_deliveries_status ON webhook_deliveries (status, received_at);
