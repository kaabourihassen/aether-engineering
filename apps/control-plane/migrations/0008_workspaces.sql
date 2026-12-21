-- M3a: repository sources and per-task workspaces (doc 08 Workspaces, IN-44, IN-47).

-- IN-44: where the executor fetches the repository from until the GitHub App (M4): https:// (anonymous) or
-- file:///var/lib/aether/sources/<name>.git. NULL = no execution for this repository.
ALTER TABLE repositories ADD COLUMN clone_url text;

CREATE TABLE workspaces (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES tasks(id),
  repository_id uuid NOT NULL REFERENCES repositories(id),
  mode text NOT NULL CHECK (mode IN ('write','read_only')),
  branch text NOT NULL,
  base_sha text NOT NULL,                 -- '' until the executor reports READY
  head_sha text,
  host_path text NOT NULL,
  sandbox_image text NOT NULL,
  container_id text,
  status text NOT NULL CHECK (status IN ('PROVISIONING','READY','IN_USE','SUSPENDED','TEARING_DOWN','DELETED','ERROR')),
  error text,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX one_write_ws_per_task ON workspaces (task_id) WHERE mode = 'write' AND status <> 'DELETED';
CREATE INDEX workspaces_repository_idx ON workspaces (repository_id);
