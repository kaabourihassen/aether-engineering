# 07 — Communication Contracts

## 1. Principles

- **Canonical format:** JSON Schema 2020-12 in `packages/contracts/schemas`. TypeScript types (+ Ajv validators) and Pydantic v2 models are generated from it, and CI fails if the generated code is stale.
- **Both ends validate.** The producer validates before sending. The consumer validates on receipt and rejects with `422 CONTRACT_VIOLATION`.
- **Versioning:** each schema has an `$id` such as `aether://contracts/outputs/ReviewReport/1`. Additive optional fields → same major. Anything else → new major, and the control plane accepts N and N-1 during migration.
- **Transport:**
  - Control plane → runtime: BullMQ job carrying only identifiers.
  - Runtime → control plane: HTTPS JSON on `/internal/v1`.
  - Runtime → executor: HTTPS JSON on executor `/v1`.
  - Control plane → executor: HTTPS JSON on executor `/v1/admin`, using a service token.
- **Headers on every internal call:** `traceparent`, `Authorization: Bearer <capability or service token>`, and `Idempotency-Key` on mutations.
- **Errors:** RFC 9457 `application/problem+json` with a stable `code`.

The notation below is TypeScript for readability. The canonical form is JSON Schema.

## 2. Common types

```ts
type UUID = string;               // uuid v7 (time-ordered)
type ISODate = string;
type Sha = string;                // 40-hex git SHA
type AgentRef = { key: string; version: string };          // "code-reviewer"@"1.2.0"
type Actor =
  | { type: 'human'; userId: UUID }
  | { type: 'agent'; agent: AgentRef; runId: UUID }
  | { type: 'system'; component: 'workflow' | 'scheduler' | 'github-sync' | 'reaper' };

type EvidenceRef =
  | { kind: 'test_run'; id: UUID }
  | { kind: 'commit'; sha: Sha; repositoryId: UUID }
  | { kind: 'pull_request'; id: UUID; headSha: Sha }
  | { kind: 'review'; id: UUID }
  | { kind: 'qa_report'; id: UUID }
  | { kind: 'security_report'; id: UUID }
  | { kind: 'approval'; id: UUID }
  | { kind: 'artifact'; id: UUID; sha256: string };

type Usage = { inputTokens: number; outputTokens: number; cachedInputTokens: number;
               costUsd: number; llmCalls: number; toolCalls: number; durationMs: number };
```

## 3. Dispatch and run lifecycle

```ts
// BullMQ job payload (queue: agent-runs). Intentionally minimal: no prompts, no secrets.
interface AgentRunJob { schemaVersion: '1'; runId: UUID; traceparent: string; idempotencyKey: string }

// POST /internal/v1/runs/{runId}/claim   (service token of the runtime worker)
interface ClaimRequest { workerId: string; runtimeVersion: string }
interface ClaimResponse {
  run: RunSpec;
  capabilityToken: string;          // EdDSA JWT, see §4
  lease: { expiresAt: ISODate; heartbeatIntervalSec: number };
}

interface RunSpec {
  runId: UUID; attempt: number; resumeFromCheckpoint: boolean;
  agent: AgentRef & { promptSha256: string; outputSchema: string; modelPolicy: { primary: string; fallback?: string } };
  projectId: UUID; taskId?: UUID; workspaceId?: UUID;
  purpose: string;                  // e.g. "implement", "review", "qa", "plan", "triage"
  input: unknown;                   // validated against agent.inputSchema
  limits: { maxSteps: number; maxCostUsd: number; wallClockSec: number; maxOutputTokens: number };
  allowedTools: string[];           // effective tool set (also inside the token)
}

// POST /internal/v1/runs/{runId}/heartbeat
interface HeartbeatRequest { step: number; usageSoFar: Usage; status: 'running' | 'waiting_tool' }
interface HeartbeatResponse { directive: 'continue' | 'pause' | 'cancel'; lease: { expiresAt: ISODate }; capabilityToken?: string }

// POST /internal/v1/runs/{runId}/events   (batched, at-least-once; dedup by eventId)
interface RunEventBatch { events: RunEvent[] }
type RunEvent = { eventId: UUID; at: ISODate; step: number } & (
  | { type: 'llm_call'; model: string; usage: Usage; latencyMs: number; stopReason: string; langfuseObservationId?: string }
  | { type: 'tool_call_started'; toolCallId: UUID; tool: string; inputDigest: string }
  | { type: 'tool_call_finished'; toolCallId: UUID; ok: boolean; errorCode?: string; durationMs: number; outputPreview: string }
  | { type: 'message'; role: 'assistant'; text: string }   // visible narration for the live view
  | { type: 'node'; node: string; phase: 'enter' | 'exit' }
  | { type: 'warning' | 'error'; code: string; message: string }
);

// POST /internal/v1/runs/{runId}/complete
interface AgentRunResult {
  schemaVersion: '1';
  status: 'succeeded' | 'failed' | 'needs_human' | 'blocked' | 'cancelled' | 'paused';
  output?: unknown;                 // must validate against RunSpec.agent.outputSchema when succeeded
  outputSchema?: string;
  handoffs: Handoff[];
  escalations: Escalation[];
  requestedTransition?: { to: TaskStatus; evidence: EvidenceRef[] };   // a request, not a command
  usage: Usage;
  error?: { class: 'TRANSIENT_INFRA' | 'LIMIT_EXCEEDED' | 'OUTPUT_SCHEMA_VIOLATION' | 'POLICY_DENIED' | 'AGENT_BLOCKED' | 'FATAL'; code: string; message: string };
}

interface Handoff { toRole: string; taskId?: UUID; summary: string; details: string; references: EvidenceRef[] }
interface Escalation { severity: 'info' | 'blocking'; audience: 'project-manager' | 'product-owner' | 'tech-lead';
                       question: string; context: string; options?: string[] }
```

## 4. Capability token claims

```json
{
  "iss": "aether-control-plane", "aud": ["aether-control-plane", "aether-executor"],
  "sub": "run:0193f2…", "jti": "…", "iat": 1766140000, "exp": 1766140900,
  "agt": "backend-developer@1.0.0", "rcl": "developer",
  "prj": "…", "tsk": "…", "wsp": "…", "repo": "…",
  "tools": ["ws.read", "ws.write", "ws.exec", "ws.git_commit", "qa.run_suite", "git.push", "github.pr.create"],
  "net": "none"
}
```

The token is signed with the control plane's Ed25519 key, and the executor verifies it through `/internal/v1/.well-known/jwks.json`. Revocation: the control plane marks the run `CANCELLED`, the gateway checks run status on every call, and the executor checks a revocation list pushed by the control plane, or a short TTL with a status lookup for mutating calls.

## 5. Tool invocation (privileged tools via the Gateway)

```ts
// POST /internal/v1/tools/{toolName}:invoke   (Bearer capability token, Idempotency-Key = runId:step:tool)
interface ToolInvocation<I> { runId: UUID; step: number; input: I }
interface ToolResult<O> { ok: true; output: O } | { ok: false; error: { code: ToolErrorCode; message: string; retryable: boolean } }
type ToolErrorCode = 'POLICY_DENIED' | 'INVALID_INPUT' | 'CONFLICT' | 'NOT_FOUND' | 'UPSTREAM_ERROR' | 'RATE_LIMITED' | 'RUN_NOT_ACTIVE';

// Examples
interface GitPushInput { workspaceId: UUID; branch: string }                      // force is not a parameter
interface GitPushOutput { remoteSha: Sha; branch: string }
interface PrCreateInput { workspaceId: UUID; title: string; report: ImplementationReport; draft?: boolean }
interface PrCreateOutput { pullRequestId: UUID; number: number; url: string; headSha: Sha }
interface PrGetDiffInput { pullRequestId: UUID; headSha: Sha; maxBytes?: number }
interface PrGetDiffOutput { headSha: Sha; baseSha: Sha; files: { path: string; status: string; additions: number; deletions: number; patch?: string; truncated: boolean }[] }
```

The PR body is rendered **by the control plane** from the structured report and the PR template (see 10 §6). The agent does not write free-form Markdown into the PR body, so required sections are always present.

## 6. Executor workspace tools

```ts
// POST /v1/workspaces/{id}/files:read     { path, startLine?, endLine? } → { content, sha256, totalLines }
// POST /v1/workspaces/{id}/files:write    { path, content, expectedSha256? } → { sha256 }
// POST /v1/workspaces/{id}/files:patch    { unifiedDiff } → { filesChanged[] }
// POST /v1/workspaces/{id}/files:search   { pattern, glob?, maxResults } → { matches[] }
// POST /v1/workspaces/{id}/exec           { argv: string[], cwd?, timeoutSec?, phase: 'build'|'test'|'install'|'tool' }
//                                          → { exitCode, stdout, stderr, truncated, durationMs, commandRunId }
// POST /v1/workspaces/{id}/git:diff       { against: 'base'|'HEAD'|Sha } → { diff, stats }
// POST /v1/workspaces/{id}/git:commit     { message, paths?: string[] } → { sha }
// POST /v1/workspaces/{id}/qa:run-suite   { suite: string /* name from repo profile */ } → TestRunRecord
```

```ts
// Created by the executor from the real process result and forwarded to the control plane.
// The agent receives a copy but can never create or edit one.
interface TestRunRecord {
  id: UUID; workspaceId: UUID; headSha: Sha; suite: string; argv: string[];
  sandboxImage: string; startedAt: ISODate; durationMs: number;
  exitCode: number; summary?: { passed: number; failed: number; skipped: number };   // parsed from JUnit/JSON reporters when available
  stdoutArtifactId: UUID; stderrArtifactId: UUID; junitArtifactId?: UUID;
  executorSignature: string;        // HMAC over the record with the executor's key: integrity of evidence
}
```

## 7. Agent output schemas (abridged)

```ts
interface ProjectPlan {
  summary: string;
  epics: { ref: string; title: string; description: string; priority: 'P0'|'P1'|'P2'|'P3';
    stories: { ref: string; title: string; userStory: string; priority: string;
      acceptanceCriteria: { ref: string; text: string }[]; dependsOn: string[] }[] }[];
  milestones: { name: string; storyRefs: string[]; goal: string }[];
  traceability: { requirementRef: string; storyRefs: string[] }[];
  openQuestions: string[]; proposedScopeChanges: string[]; risks: string[];
}

interface ArchitectureProposal {
  overview: string; components: { name: string; responsibility: string; interfaces: string[] }[];
  apiContracts: { name: string; method?: string; path?: string; request: object; response: object; errors: object[] }[];
  dataModels: { name: string; fields: object[]; migrationsNeeded: boolean }[];
  adrDrafts: { title: string; context: string; decision: string; alternatives: string[]; consequences: string[] }[];
  risks: string[]; openQuestions: string[];
}

interface TaskBreakdown {
  storyId: UUID;
  tasks: { ref: string; title: string; type: 'feature'|'bugfix'|'infrastructure'; requiredRole: 'backend'|'frontend'|'ai'|'devops';
           objective: string; acceptanceCriteria: string[]; likelyPaths: string[]; contractRefs: string[];
           testExpectations: string[]; dependsOn: string[]; estimatedSize: 'S'|'M'|'L' }[];
}

interface ImplementationReport {
  taskId: UUID; branch: string; headSha: Sha; objective: string; summary: string;
  filesChanged: { path: string; changeType: 'added'|'modified'|'deleted'; purpose: string }[];
  technicalDecisions: { decision: string; rationale: string }[];
  testsExecuted: { testRunId: UUID; suite: string }[];            // results are looked up, not self-reported
  acceptanceCriteria: { criterionId: UUID; status: 'met'|'partial'|'not_met'; evidence: string }[];
  addressedFindings: { findingId: UUID; resolution: 'fixed'|'disputed'; note: string }[];
  knownLimitations: string[]; newDependencies: { name: string; version: string; licence: string; reason: string }[];
}

interface ReviewReport {
  pullRequestId: UUID; headSha: Sha;
  outcome: 'APPROVED' | 'APPROVED_WITH_COMMENTS' | 'CHANGES_REQUESTED' | 'REJECTED';
  summary: string;
  criteriaAssessment: { criterionId: UUID; status: 'met'|'partial'|'not_met'; evidence: string }[];
  findings: Finding[];
}
interface Finding {
  id?: UUID; severity: 'CRITICAL'|'HIGH'|'MEDIUM'|'LOW'|'NIT';
  category: 'correctness'|'architecture'|'security'|'maintainability'|'performance'|'error_handling'|'tests'|'dependencies';
  file?: string; line?: number; title: string; rationale: string; suggestion: string; blocking: boolean;
}

interface QAReport {
  pullRequestId: UUID; headSha: Sha; verdict: 'PASSED' | 'FAILED';
  scenarios: { criterionId: UUID; name: string; steps: string[]; expected: string; actual: string; status: 'pass'|'fail'|'blocked'; testRunId: UUID }[];
  regressions: string[]; flaky: string[]; bugReports: BugReport[];
}
interface BugReport { title: string; severity: 'CRITICAL'|'HIGH'|'MEDIUM'|'LOW'; headSha: Sha; sandboxImage: string;
  stepsToReproduce: string[]; expected: string; actual: string; logExcerptArtifactId?: UUID; suspectedArea?: string; testRunId: UUID }

interface SecurityReport {
  pullRequestId?: UUID; headSha: Sha; verdict: 'PASS' | 'PASS_WITH_FINDINGS' | 'BLOCK';
  scannerRuns: { scanner: string; version: string; artifactId: UUID; exitCode: number }[];
  findings: { cwe?: string; severity: 'CRITICAL'|'HIGH'|'MEDIUM'|'LOW'; file?: string; line?: number; title: string;
              exploitScenario: string; remediation: string; source: 'scanner'|'manual'; falsePositive?: { reason: string } }[];
}

interface ReleaseReadinessReport {
  version: string; verdict: 'READY' | 'NOT_READY';
  included: { taskId: UUID; prNumber: number; mergedSha: Sha; evidence: EvidenceRef[] }[];
  excluded: { taskId: UUID; reason: string }[];
  releaseNotes: string; deploymentPlan: { steps: string[]; migrations: string[]; verification: string[]; rollback: string[] };
  blockingReasons: string[];
}
```

## 8. Domain events (outbox → SSE / workflow policies)

`project.created · requirements.submitted · plan.submitted · approval.requested · approval.decided · task.created · task.transitioned · run.created · run.claimed · run.event · run.completed · run.failed · run.escalated · workspace.provisioned · pr.opened · pr.synchronized · pr.merged · pr.closed · review.submitted · qa.reported · security.reported · release.prepared`

Each event has the envelope `{ id, type, occurredAt, actor: Actor, projectId, subject: { type, id }, data, traceparent }`.
