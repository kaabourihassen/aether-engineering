-- M7b restore drill (IN-121): data a restore must bring back, beside what the API created (users, the project,
-- audit events): a repository, two tasks and a workspace (doc 11 workspace metadata), and an artifact row whose
-- bytes the drill puts in the data volume. :project_key, :artifact_id, :artifact_sha and :artifact_size are psql vars.
\set ON_ERROR_STOP on
WITH p AS (SELECT id FROM projects WHERE key = :'project_key'),
r AS (
  INSERT INTO repositories (id, project_id, full_name, default_branch, clone_url)
  SELECT gen_random_uuid(), p.id, 'drill/app', 'main', 'file:///drill/app.git' FROM p RETURNING id, project_id
),
t AS (
  INSERT INTO tasks (id, project_id, key, kind, type, title, required_role, repository_id, status, created_by_actor)
  SELECT gen_random_uuid(), r.project_id, k, 'task', 'feature', 'Drill task ' || k, 'backend', r.id, 'CREATED', '{"type":"system","component":"drill"}'
    FROM r, unnest(ARRAY[:'project_key' || '-1', :'project_key' || '-2']) AS k
  RETURNING id, repository_id
)
INSERT INTO workspaces (id, task_id, repository_id, mode, branch, base_sha, host_path, sandbox_image, status)
SELECT gen_random_uuid(), t.id, t.repository_id, 'write', 'aether/drill', repeat('a', 40), '/var/lib/aether/workspaces/drill', 'aether/sandbox-node:dev', 'READY'
  FROM t LIMIT 1;
INSERT INTO artifacts (id, project_id, kind, media_type, size_bytes, sha256, storage_path, redacted)
SELECT :'artifact_id'::uuid, id, 'stdout', 'text/plain', :artifact_size, :'artifact_sha', 'artifacts/2026/12/' || :'artifact_sha', true
  FROM projects WHERE key = :'project_key';
