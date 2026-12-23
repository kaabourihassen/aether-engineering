-- M7b (IN-121): one check value per secret the stored data depends on (sha256 of a labelled secret, never the secret),
-- written by the control plane at start, so a backup records which secrets it needs and restore.sh can refuse others.
CREATE TABLE platform_secret_checks (
  name text PRIMARY KEY,
  check_sha256 text NOT NULL CHECK (check_sha256 ~ '^[0-9a-f]{64}$'),
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE ON platform_secret_checks TO aether_app;
