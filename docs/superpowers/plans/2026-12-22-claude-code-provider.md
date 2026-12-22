# Claude Code Model Provider Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the agent runtime use the Product Owner's Claude Code subscription instead of an Anthropic API key, selected by one setting (`LLM_PROVIDER=claude-code`), with every platform guarantee unchanged: the sandbox, platform verification, evidence, limits and approvals.

**Architecture:**
- **`ClaudeCodeModelClient`** (runtime, `llm/claude_code.py`) runs the `claude` CLI headless (`claude -p`) as a subprocess. Built-in tools are off (`--tools ""`), user settings, CLAUDE.md, hooks, plugins and other MCP servers are ignored (`--setting-sources ""`, `--strict-mcp-config`), and each run gets its own empty working directory and `CLAUDE_CONFIG_DIR`.
- **Single-shot calls** (PM, TL, architect, structured calls) send the rendered conversation on stdin with `--output-format json` and, when the call has an output schema, `--json-schema`; the result's `structured_output` / `result`, `usage` and `stop_reason` map to `ModelResponse`.
- **Tool sessions** (developer agents): Claude Code owns the inner tool loop, so the developer graph's act ⇄ tools part becomes one delegated `act` step. The workspace tools reach Claude Code through a stdio MCP server, `aether_runtime.mcp_bridge`, a stdlib-only relay that Claude Code launches. It connects back to the runtime over 127.0.0.1 with a per-session secret, so every tool call still runs in the runtime process through `WorkspaceTools` (the run's current capability token, capability filtering, the 16 000-character cap, tool events, policy-denial counting, directives). Verify feedback and the final report resume the same Claude Code session (`--resume`); the report uses `--json-schema` with the `ImplementationReport` schema.
- **Credential:** a long-lived token from `claude setup-token`, stored as the Docker secret `claude_code_oauth_token` and passed only in the `claude` subprocess's environment (`CLAUDE_CODE_OAUTH_TOKEN`). It is never given to the executor or sandboxes, never logged (registered with the runtime redactor), never stored in Postgres.

**Tech Stack:** Python 3.12 asyncio subprocesses and TCP streams, the Claude Code CLI 2.1.x (pinned in the runtime image, Node 24), MCP over stdio (JSON-RPC 2.0, newline-delimited).

**Spec:** Master prompt constraints (credentials, sandbox, evidence); `docs/blueprint/04-agent-runtime-python.md` §5 (provider-neutral `ModelClient`), §6 (tool loop); 13 (secrets table, TH7 redaction); 16 (D-records: this is an architectural change approved by the PO on 2026-12-22, recorded as a decision).

## Global Constraints

- One switch: `LLM_PROVIDER` ∈ {`anthropic` (default), `claude-code`}; `LLM_FAKE_SCRIPT` still overrides both.
- The `claude` subprocess always runs with: `-p`, `--tools ""`, `--strict-mcp-config`, `--setting-sources ""`, `--disable-slash-commands`, `--model <requested model id>`, `--effort <effort>`, `--system-prompt <rendered system>`, cwd and `CLAUDE_CONFIG_DIR` in a fresh per-call (single shot) or per-run (session) temporary directory removed afterwards, env limited to `PATH`, `HOME` (the temp dir), `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`, `DISABLE_AUTOUPDATER=1`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, plus proxy variables if set.
- Sessions add `--mcp-config` naming only the `aether` bridge server, `--allowedTools` = exactly the `mcp__aether__<tool>` names the run's capabilities allow, `--permission-mode dontAsk` (anything not allowed is denied, never prompted).
- No new Python dependency; the bridge is stdlib only.
- Usage is accounted from the CLI's `usage` with our own pricing table (the CLI's `total_cost_usd` is list price and is ignored); limits (`max_cost_usd`, steps, wall clock) apply as with the API.
- Never fabricate evidence: verification, `headSha` and `testsExecuted` stay the platform's (IN-66).

## Decisions (record as IN-68..IN-71 and D-20)

- **D-20 / IN-68 Claude Code provider:** why (PO request: use the subscription, no API key), alternatives (API key; `ant auth login` still bills a Console account), trade-offs (subscription limits shared with the PO's own use; less exact accounting; Claude Code's own system prompt sections are replaced by ours via `--system-prompt`), security (token only in the subprocess env; no built-in tools; no user settings). Error mapping: `is_error` with `api_error_status` 429/500/502/503/529, a killed or timed-out process, or a missing result → `LlmUnavailable`; authentication failures (`api_error_status` 401/403, or a result text naming login/authentication) and an unknown model → `LlmFatal`; `stop_reason == "refusal"` → `ModelRefused`; the binary missing → `LlmFatal` `CLAUDE_CODE_NOT_INSTALLED`.
- **IN-69 Conversation rendering:** single-shot calls render `messages` to one stdin prompt: user turns as text; assistant turns (repairs) as `<previous_reply>…</previous_reply>` followed by the next user text. Thinking blocks are dropped (another model cannot read them anyway).
- **IN-70 MCP bridge:** JSON-RPC methods `initialize` (protocol version echoed, `capabilities.tools`), `notifications/initialized`, `ping`, `tools/list` (the allowed `ToolSpec`s), `tools/call` (→ `WorkspaceTools.run`; result `{content: [{type: 'text', text}], isError}`); anything else → error −32601. The runtime listens on 127.0.0.1 port 0 per session; the bridge sends the secret as its first line; a wrong secret closes the connection.
- **IN-71 Delegated developer loop:** `DeveloperAgent` uses the session path when the model client is a `ToolSessionClient`. Steps are counted from the session's tool calls; over `max_steps` the process is killed and the run ends `MAX_STEPS`; a cancel or pause directive seen on a tool call kills the process; 3 policy denials end `POLICY_DENIALS` as before. Verify (max 2 feedback rounds) and finalize resume the session.

## Review Focus

1. A run whose capabilities lack `ws.exec`: Claude Code must not be able to call it (not listed, not allowed) — and no built-in Bash/Edit/Read tool may exist in the session.
2. The capability token renews mid-session: tool calls must use the current token, not the one at session start.
3. The `claude` process hangs or floods stdout: the wall-clock limit kills it and the run ends transient, with no orphan process or temp directory left.
4. The OAuth token appearing in a log line, an exception message, a run event or the stored output.
5. The user's own `~/.claude` (CLAUDE.md, hooks, MCP servers, plugins) influencing an agent run.

## File Structure

- Create `services/agent-runtime/src/aether_runtime/llm/claude_code.py`, `src/aether_runtime/mcp_bridge.py`, `src/aether_runtime/llm/tool_session.py` (bridge server side + session driver).
- Modify `settings.py`, `main.py`, `agents/developer.py`, `graphs/tool_loop.py` (delegated act), `llm/__init__.py`.
- Create tests `tests/test_claude_code_client.py`, `tests/test_mcp_bridge.py`, `tests/test_developer_claude_code.py`, fake CLI `tests/fakes/fake_claude.py`.
- Modify `services/Dockerfile` (Node 24 + pinned CLI for the runtime target), `infra/compose/docker-compose.yml`, `scripts/init-secrets.mjs` (empty `claude_code_oauth_token` file), docs.

---

### Task 1: Single-shot provider

**Interfaces:** Produces `ClaudeCodeModelClient(bin: str, oauth_token: str | None, timeout_s: float = 600)` implementing `ModelClient.complete` for calls without tools (with tools → `LlmFatal("tool calls need a tool session")`); settings `llm_provider`, `claude_code_bin` (default `claude`), secret `CLAUDE_CODE_OAUTH_TOKEN`.

- [ ] **Step 1: Failing tests** with `fake_claude.py` (reads argv + stdin, writes them to a log file named by an env var, prints a scripted result JSON): `argv carries every Global Constraints flag and the requested model and effort`; `the env holds only the allowed variables`; `an output schema is passed as --json-schema and structured_output becomes the text`; `usage maps to input/output/cache tokens`; `429 result → LlmUnavailable`; `401 → LlmFatal`; `refusal → ModelRefused`; `a process over its timeout is killed → LlmUnavailable and the temp dir is gone`; `an assistant repair turn renders as <previous_reply>`; `a missing binary → LlmFatal CLAUDE_CODE_NOT_INSTALLED`; `the token never appears in the exception text`.
- [ ] **Step 2: Run** `uv run pytest -q services/agent-runtime/tests/test_claude_code_client.py`. Expected: FAIL.
- [ ] **Step 3: Implement** with `asyncio.create_subprocess_exec`, stdin prompt, `asyncio.wait_for`, kill on timeout, `tempfile.TemporaryDirectory`.
- [ ] **Step 4: Run.** Expected: PASS. `main.py` selects the client from `llm_provider`.
- [ ] **Step 5: Commit** `feat(runtime): Claude Code provider for single-shot model calls`.

### Task 2: MCP bridge and tool sessions

**Interfaces:** Produces `ToolSessionClient` protocol with `async session(*, model, system, prompt, effort, tools: ToolHandler, max_tool_calls, resume: str | None, output_schema) -> SessionResult {session_id, text, structured, usage: ModelResponse-like, tool_calls: int, stopped: 'done' | 'max_steps' | 'killed'}`; `ToolHandler` protocol `specs() / run(name, input) -> ToolOutcome / stop_reason() -> str | None`; `mcp_bridge.main()` (`python -m aether_runtime.mcp_bridge <port> <secret-file>`).

- [ ] **Step 1: Failing tests:** `the bridge relays initialize, tools/list and tools/call to the runtime listener and answers in order`; `a wrong secret is refused`; `an unknown method → -32601`; `a session passes --mcp-config with only the aether server and --allowedTools with only the allowed mcp__aether__ names`; `tool calls run through the handler with the current token` (handler swaps tokens between calls); `the 21st tool call with max 20 kills the process → max_steps`; `a stop reason from the handler kills the process`; `resume passes --resume <session id>`. The fake CLI for sessions speaks MCP to the bridge it is configured with (spawns the bridge command from the config, sends scripted tools/call requests) and prints a stream-json transcript.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** the listener (asyncio `start_server` on 127.0.0.1:0), the bridge relay (threads for stdin→socket and socket→stdout), the stream-json reader (count `tool_use` blocks in `assistant` events; take `result`).
- [ ] **Step 4: Run.** Expected: PASS. **Live probe:** one real `claude -p` session with a two-tool fake handler (`ws_list_files`, `ws_read_file` on an in-memory tree); expect the model to call both and the transcript to show only `mcp__aether__*` tools.
- [ ] **Step 5: Commit** `feat(runtime): MCP bridge and Claude Code tool sessions`.

### Task 3: Developer agent on Claude Code

- [ ] **Step 1: Failing tests** (`test_developer_claude_code.py`, fake session client): `a verified branch yields the report with platform-verified headSha and testsExecuted`; `verify feedback resumes the same session at most twice, then VERIFY_FAILED`; `max_steps → MAX_STEPS`; `three denials → POLICY_DENIALS`; `tool events are emitted for each call`; `the report is requested with the ImplementationReport schema`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** the delegated path in `DeveloperAgent` (`isinstance(model, ToolSessionClient)`), reusing `missing_evidence`, `passing_records` and the finalize overwrite.
- [ ] **Step 4: Run** the runtime suite. Expected: PASS.
- [ ] **Step 5: Commit** `feat(runtime): developer agents run their tool loop inside Claude Code`.

### Task 4: Image, compose, docs, live eval

- [ ] **Step 1:** Runtime image installs Node 24 and `@anthropic-ai/claude-code@2.1.355` (pinned) for the runtime target only; compose passes `LLM_PROVIDER` (default `anthropic`) and mounts the `claude_code_oauth_token` secret on agent-runtime only; `init-secrets` writes an empty token file. Docs: D-20 in `16-decisions.md`, IN-68..IN-71, README "LLM agents (Claude Code subscription)": run `claude setup-token`, paste the token into `infra/compose/secrets/claude_code_oauth_token`, set `LLM_PROVIDER=claude-code`.
- [ ] **Step 2: Run** every check (ruff, format, mypy, pytest, pnpm lint/typecheck/codegen:check/test, integration). Expected: green.
- [ ] **Step 3: Live eval** (uses the subscription): `-p aether-cc` stack with `LLM_PROVIDER=claude-code`, the token from the PO's `claude setup-token` if provided, otherwise the probe is the evidence; run `eval-developer.mjs --item agents/evals/backend-developer/nest-farewell`. Expected: `IMPLEMENTATION_COMPLETE`, grader passed. This is the keyed M3 AC 7 run.
- [ ] **Step 4: Commit** `docs: Claude Code provider (D-20, IN-68..IN-71)`.

M4a's IN numbers shift to IN-72..IN-76.
