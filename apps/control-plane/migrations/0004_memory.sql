-- M2c: scoped memory (doc 08 §2 "Memory (pgvector)", §4; D-10; U-02 resolved by IN-24: 1024 dimensions).
-- The control plane is the only client of these tables; scope is enforced in its queries from token claims (IN-27).

CREATE TABLE memory_documents (
  id uuid PRIMARY KEY,
  scope text NOT NULL CHECK (scope IN ('organization','project','task')),
  project_id uuid REFERENCES projects(id), task_id uuid REFERENCES tasks(id),
  kind text NOT NULL,                       -- standard, policy, pr_template, requirement, adr, convention, architecture, handoff, review_summary, qa_summary, decision
  title text NOT NULL, body_md text NOT NULL, source jsonb NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('proposed','active','superseded','archived')),
  pinned boolean NOT NULL DEFAULT false,
  supersedes_id uuid REFERENCES memory_documents(id),
  content_sha256 text NOT NULL, approval_id uuid REFERENCES approvals(id),
  -- IN-26: what the chunks currently in memory_chunks were built from (NULL = not indexed yet).
  indexed_sha256 text, indexed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((scope = 'organization' AND project_id IS NULL AND task_id IS NULL)
      OR (scope = 'project' AND project_id IS NOT NULL AND task_id IS NULL)
      OR (scope = 'task' AND project_id IS NOT NULL AND task_id IS NOT NULL))
);
CREATE INDEX memory_documents_scope_idx ON memory_documents (scope, project_id, task_id, status);
-- IN-28: at most one active document per policy file.
CREATE UNIQUE INDEX memory_documents_policy_file_uq ON memory_documents ((source->>'path'))
  WHERE source->>'type' = 'policy_file' AND status = 'active';

CREATE TABLE memory_chunks (
  id uuid PRIMARY KEY, document_id uuid NOT NULL REFERENCES memory_documents(id) ON DELETE CASCADE,
  scope text NOT NULL, project_id uuid, task_id uuid,      -- denormalised for filtered ANN search
  ordinal int NOT NULL, content text NOT NULL, token_count int NOT NULL,
  embedding vector(1024) NOT NULL,
  embedding_model text NOT NULL,
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  UNIQUE (document_id, ordinal)
);
CREATE INDEX memory_chunks_hnsw ON memory_chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX memory_chunks_scope_idx ON memory_chunks (scope, project_id, task_id);
CREATE INDEX memory_chunks_tsv_idx ON memory_chunks USING gin (tsv);
