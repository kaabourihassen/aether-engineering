-- IN-155 (LW-60, 2026-12-29): the description the platform writes for a pull request, so QA and the code reviewer
-- can read what it says (criteria such as "the PR includes its output" are about it). Rewritten on every push.
ALTER TABLE pull_requests ADD COLUMN body text;
