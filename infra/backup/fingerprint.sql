-- M7b (IN-121): what a restore must reproduce, as one JSON line. Taken by backup.sh in the dump's own snapshot and
-- again by restore.sh right after pg_restore (before anything writes); the two must be identical.
SET TIME ZONE 'UTC';
SELECT json_build_object(
  'schema', (SELECT max(version) FROM schema_migrations),
  'users', (SELECT count(*) FROM users),
  'projects', (SELECT json_build_object('n', count(*), 'md5', md5(coalesce(string_agg(p::text, '|' ORDER BY p.id), ''))) FROM projects p),
  'tasks', (SELECT json_build_object('n', count(*), 'md5', md5(coalesce(string_agg(t::text, '|' ORDER BY t.id), ''))) FROM tasks t),
  'workspaces', (SELECT json_build_object('n', count(*), 'md5', md5(coalesce(string_agg(w::text, '|' ORDER BY w.id), ''))) FROM workspaces w),
  'artifacts', (SELECT json_build_object('n', count(*), 'md5', md5(coalesce(string_agg(a::text, '|' ORDER BY a.id), ''))) FROM artifacts a),
  'audit', (SELECT json_build_object('n', count(*), 'headSeq', max(seq),
             'headHash', (SELECT encode(hash, 'hex') FROM audit.events ORDER BY seq DESC LIMIT 1)) FROM audit.events)
)::text;
