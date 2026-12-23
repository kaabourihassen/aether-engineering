# Code Reviewer eval (M5 AC 2)

There are 25 small pull requests. Each item directory holds four things:
- `item.yaml`: the task's title, description and acceptance criteria, plus the seeded defects as labels;
- `diff.patch`: the PR's unified diff;
- `files/`: the changed files after the change, plus any context files;
- the seeded defects themselves, inside those files.

20 items carry one seeded **CRITICAL** defect each. The 5 `clean-*` items are correct changes.

The Code Reviewer sees only what the control plane would give it: the task, the criteria and the diff. It also gets read-only workspace tools, which `files/` serves. It never sees `item.yaml`'s labels, and no identifier or comment names a defect.

**Grading** (`aether_runtime.evals.reviewer_eval`, IN-112): a seeded defect is detected when one finding meets all of these:
- it blocks;
- it is CRITICAL or HIGH;
- it names the seeded file;
- when both sides give a line, it lies within ±8 lines of the seeded line.

**Thresholds:** recall ≥ 0.95 over the seeded CRITICAL defects, and no `APPROVED` outcome on an item that has one. The clean items report the block rate on correct changes.

```sh
uv run python -m aether_runtime.evals.reviewer_eval --check        # validates the items (CI)
# Keyed run, inside the runtime image (it spends LLM usage: about 25 reviews):
docker compose -f infra/compose/docker-compose.yml -p aether-m5e run --rm --no-deps -e LLM_PROVIDER=claude-code \
  --entrypoint python agent-runtime -m aether_runtime.evals.reviewer_eval --items /app/agents/evals/code-reviewer
```

The defect values are fake: the hardcoded-secret item’s signing key is made up, and no item holds a provider-format key (GitHub push protection rejects those).
