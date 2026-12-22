# backend-developer / nest-farewell

M3 acceptance criterion 7: a backend developer run implements a small feature in a NestJS repository it has never
seen, and a grader it never sees judges the result.

- **Fixture:** `infra/sandbox/fixtures/nest-greeting` (`GET /greeting/:name`).
- **Task:** add `GET /farewell/:name` → `Goodbye, <name>!`, with a 400 for a blank name (`item.yaml`).
- **Grader:** `grader/farewell.grader.test.ts`, copied into the finished worktree's `test/` and run with `npm test`
  in a `--network none` sandbox container. The agent's own tests run too; any failure fails the item.
- **Plumbing run:** `solution.json` holds scripted-model steps that solve the item, for an end-to-end run without an
  LLM key (`LLM_FAKE_SCRIPT`). It proves the platform, not the model: a keyed run is the real measurement.

Run it against a live stack (see `scripts/eval-developer.mjs --help`):

```bash
E2E_EMAIL=… E2E_PASSWORD=… node scripts/eval-developer.mjs --item agents/evals/backend-developer/nest-farewell --project aether-m3e
```
