-- M2d: requirements → PM plan → approval (IN-30, IN-33, IN-34).

-- IN-30: the REQ-<n> ids extracted when a document is submitted.
ALTER TABLE requirement_documents ADD COLUMN requirement_refs text[] NOT NULL DEFAULT '{}';

-- One row per accepted PM plan (a plan that passed IN-33 validation); the PO approves or rejects it.
CREATE TABLE project_plans (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  requirement_document_id uuid NOT NULL REFERENCES requirement_documents(id),
  run_id uuid NOT NULL UNIQUE REFERENCES agent_runs(id),
  attempt integer NOT NULL,
  plan jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','superseded')),
  approval_id uuid REFERENCES approvals(id),
  task_map jsonb NOT NULL DEFAULT '{}', -- plan ref → task id, filled when the plan is approved
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX project_plans_document_idx ON project_plans (requirement_document_id);
CREATE UNIQUE INDEX project_plans_approval_idx ON project_plans (approval_id) WHERE approval_id IS NOT NULL;
