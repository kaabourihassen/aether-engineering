-- M3d (I3): whether a test run started from a fresh tree (ignored files removed, the profile's install re-run).
-- M4 gates accept evidence only when fresh_install AND NOT dirty AND NOT scripts_changed (IN-62).

ALTER TABLE test_runs ADD COLUMN fresh_install boolean NOT NULL DEFAULT false;
