-- 0002 — M2a task engine: projects, requirements, repositories, tasks, transitions, approvals.
-- Source: docs/blueprint/08-database-schema.md §2. Deviations: IN-12 (repositories before GitHub).

-- ───────────── Projects ─────────────
CREATE TABLE projects (
  id uuid PRIMARY KEY,
  key text UNIQUE NOT NULL CHECK (key ~ '^[A-Z][A-Z0-9]{1,9}$'),
  name text NOT NULL,
  description text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','archived')),
  task_seq int NOT NULL DEFAULT 0,
  budget_usd_monthly numeric(12,2),
  budget_usd_per_task numeric(12,2),
  settings jsonb NOT NULL DEFAULT '{}',
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 0
);

-- ───────────── Approvals ─────────────
CREATE TABLE approvals (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  kind text NOT NULL CHECK (kind IN ('requirements','plan','architecture','scope_change','sensitive_operation','merge','release','deployment','resume_escalated')),
  subject_type text NOT NULL,
  subject_id uuid NOT NULL,
  bound_sha text,
  summary text NOT NULL,
  details jsonb NOT NULL,
  evidence jsonb NOT NULL DEFAULT '[]',
  requested_by jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired','superseded')),
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  decision_note text,
  mfa_verified boolean NOT NULL DEFAULT false,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX approvals_pending_idx ON approvals (project_id, status) WHERE status = 'pending';
CREATE INDEX approvals_subject_idx ON approvals (subject_type, subject_id);

-- ───────────── Requirements ─────────────
CREATE TABLE requirement_documents (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  revision int NOT NULL,
  title text NOT NULL,
  body_md text NOT NULL,
  status text NOT NULL CHECK (status IN ('draft','submitted','approved','superseded')),
  approval_id uuid REFERENCES approvals(id),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, revision)
);

-- ───────────── Repositories (IN-12: GitHub linkage nullable until M4) ─────────────
CREATE TABLE repositories (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  installation_id uuid,                     -- FK to github_installations added in M4
  github_repo_id bigint,
  full_name text NOT NULL,
  default_branch text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  protected_branches text[] NOT NULL DEFAULT '{}',
  branch_protection_verified_at timestamptz,
  execution_profile jsonb NOT NULL DEFAULT '{}',
  sensitive_paths text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 0,
  UNIQUE (project_id, github_repo_id),
  UNIQUE (project_id, full_name)
);

-- ───────────── Tasks ─────────────
CREATE TYPE task_status AS ENUM (
  'CREATED','PLANNING','READY','ASSIGNED','IN_PROGRESS','IMPLEMENTATION_COMPLETE','PR_OPEN',
  'IN_REVIEW','REVIEW_APPROVED','QA_IN_PROGRESS','QA_PASSED','AWAITING_HUMAN_APPROVAL','MERGED','DONE',
  'BLOCKED','CHANGES_REQUESTED','QA_FAILED','REJECTED','CANCELLED','FAILED');

CREATE TABLE tasks (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  key text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('epic','story','task')),
  type text CHECK (type IN ('feature','bugfix','infrastructure')),
  parent_id uuid REFERENCES tasks(id),
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  priority text NOT NULL DEFAULT 'P2' CHECK (priority IN ('P0','P1','P2','P3')),
  required_role text CHECK (required_role IN ('backend','frontend','ai','devops')),
  repository_id uuid REFERENCES repositories(id),
  status task_status NOT NULL DEFAULT 'CREATED',
  status_before_block task_status,
  blocked_reason text,
  review_cycles int NOT NULL DEFAULT 0,
  qa_cycles int NOT NULL DEFAULT 0,
  spec jsonb NOT NULL DEFAULT '{}',
  plan_approval_id uuid REFERENCES approvals(id),
  created_by_actor jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 0,
  UNIQUE (project_id, key),
  CONSTRAINT tasks_kind_fields CHECK (kind = 'task' OR (type IS NULL AND required_role IS NULL))
);
CREATE INDEX tasks_board_idx ON tasks (project_id, status, priority);
CREATE INDEX tasks_parent_idx ON tasks (parent_id);

CREATE TABLE acceptance_criteria (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES tasks(id),
  ref text NOT NULL,
  text text NOT NULL,
  position int NOT NULL,
  UNIQUE (task_id, ref)
);

CREATE TABLE task_dependencies (
  task_id uuid NOT NULL REFERENCES tasks(id),
  depends_on_id uuid NOT NULL REFERENCES tasks(id),
  kind text NOT NULL DEFAULT 'finish_to_start',
  PRIMARY KEY (task_id, depends_on_id),
  CHECK (task_id <> depends_on_id)
);
CREATE INDEX task_dependencies_rev_idx ON task_dependencies (depends_on_id);

CREATE TABLE task_transitions (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES tasks(id),
  from_status task_status NOT NULL,
  to_status task_status NOT NULL,
  actor jsonb NOT NULL,
  reason text,
  evidence jsonb NOT NULL DEFAULT '[]',
  run_id uuid,
  task_version int NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX task_transitions_task_idx ON task_transitions (task_id, occurred_at);

-- State history is append-only for the application (doc 12 invariant 6).
REVOKE UPDATE, DELETE ON task_transitions FROM aether_app;
