-- M7b (IN-121, U-16): artifact retention. An expired artifact keeps its row (test and scanner runs refer to it, and
-- its sha256 still proves what was stored); purged_at marks the content as gone by policy, content_deleted_at records
-- that the executor removed the bytes (once no unexpired row shares the sha256).
ALTER TABLE artifacts ADD COLUMN purged_at timestamptz;
ALTER TABLE artifacts ADD COLUMN content_deleted_at timestamptz;
CREATE INDEX artifacts_sha256_idx ON artifacts (sha256);
