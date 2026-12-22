-- M3e (IN-63): what the executor last reported about the task branch, for the T5 guards.
ALTER TABLE workspaces
  ADD COLUMN commits_ahead integer NOT NULL DEFAULT 0,
  ADD COLUMN head_dirty boolean NOT NULL DEFAULT false;
