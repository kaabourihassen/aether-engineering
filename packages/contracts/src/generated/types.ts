/* eslint-disable */
// GENERATED FILE: do not edit. Source: packages/contracts/schemas. Run `pnpm codegen`.

/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "Uuid".
 */
export type Uuid = string;
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "IsoDateTime".
 */
export type IsoDateTime = string;
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "RunEvent".
 */
export type RunEvent =
  LlmCallEvent | ToolCallStartedEvent | ToolCallFinishedEvent | MessageEvent | NodeEvent | DiagnosticEvent;

export interface AetherContracts {}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "AgentRef".
 */
export interface AgentRef {
  key: string;
  version: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "Usage".
 */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUsd: number;
  llmCalls: number;
  toolCalls: number;
  durationMs: number;
}
/**
 * RFC 9457 problem details with a stable Aether error code.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "Problem".
 */
export interface Problem {
  type: string;
  title: string;
  status: number;
  code: string;
  detail?: string;
  errors?: {
    [k: string]: unknown | undefined;
  }[];
  [k: string]: unknown | undefined;
}
/**
 * BullMQ job payload on queue agent-runs. Identifiers only: no prompts, no secrets.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "AgentRunJob".
 */
export interface AgentRunJob {
  schemaVersion: '1';
  runId: Uuid;
  traceparent?: string;
  idempotencyKey: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ClaimRequest".
 */
export interface ClaimRequest {
  workerId: string;
  runtimeVersion: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "RunLimits".
 */
export interface RunLimits {
  maxSteps: number;
  maxCostUsd: number;
  wallClockSec: number;
  maxOutputTokens: number;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "RunAgent".
 */
export interface RunAgent {
  key: string;
  version: string;
  promptSha256: string;
  outputSchema: string;
  modelPolicy: {
    primary: string;
    fallback?: string;
  };
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "RunSpec".
 */
export interface RunSpec {
  runId: Uuid;
  attempt: number;
  resumeFromCheckpoint: boolean;
  agent: RunAgent;
  projectId?: Uuid;
  taskId?: Uuid;
  workspaceId?: Uuid;
  purpose: string;
  input: {
    [k: string]: unknown | undefined;
  };
  limits: RunLimits;
  allowedTools: string[];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "Lease".
 */
export interface Lease {
  expiresAt: IsoDateTime;
  heartbeatIntervalSec: number;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ClaimResponse".
 */
export interface ClaimResponse {
  run: RunSpec;
  capabilityToken: string;
  lease: Lease;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "HeartbeatRequest".
 */
export interface HeartbeatRequest {
  step: number;
  usageSoFar: Usage;
  status: 'running' | 'waiting_tool';
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "HeartbeatResponse".
 */
export interface HeartbeatResponse {
  directive: 'continue' | 'pause' | 'cancel';
  lease: Lease;
  capabilityToken?: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "LlmCallEvent".
 */
export interface LlmCallEvent {
  eventId: Uuid;
  at: IsoDateTime;
  step: number;
  type: 'llm_call';
  model: string;
  usage: Usage;
  latencyMs: number;
  stopReason: string;
  langfuseObservationId?: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ToolCallStartedEvent".
 */
export interface ToolCallStartedEvent {
  eventId: Uuid;
  at: IsoDateTime;
  step: number;
  type: 'tool_call_started';
  toolCallId: Uuid;
  tool: string;
  inputDigest: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ToolCallFinishedEvent".
 */
export interface ToolCallFinishedEvent {
  eventId: Uuid;
  at: IsoDateTime;
  step: number;
  type: 'tool_call_finished';
  toolCallId: Uuid;
  ok: boolean;
  errorCode?: string;
  durationMs: number;
  outputPreview: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "MessageEvent".
 */
export interface MessageEvent {
  eventId: Uuid;
  at: IsoDateTime;
  step: number;
  type: 'message';
  role: 'assistant';
  text: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "NodeEvent".
 */
export interface NodeEvent {
  eventId: Uuid;
  at: IsoDateTime;
  step: number;
  type: 'node';
  node: string;
  phase: 'enter' | 'exit';
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "DiagnosticEvent".
 */
export interface DiagnosticEvent {
  eventId: Uuid;
  at: IsoDateTime;
  step: number;
  type: 'warning' | 'error';
  code: string;
  message: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "RunEventBatch".
 */
export interface RunEventBatch {
  /**
   * @minItems 1
   * @maxItems 500
   */
  events: [RunEvent, ...RunEvent[]];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "Handoff".
 */
export interface Handoff {
  toRole: string;
  taskId?: Uuid;
  summary: string;
  details: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "Escalation".
 */
export interface Escalation {
  severity: 'info' | 'blocking';
  audience: 'project-manager' | 'product-owner' | 'tech-lead';
  question: string;
  context: string;
  options?: string[];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "RunError".
 */
export interface RunError {
  class: 'TRANSIENT_INFRA' | 'LIMIT_EXCEEDED' | 'OUTPUT_SCHEMA_VIOLATION' | 'POLICY_DENIED' | 'AGENT_BLOCKED' | 'FATAL';
  code: string;
  message: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "AgentRunResult".
 */
export interface AgentRunResult {
  schemaVersion: '1';
  status: 'succeeded' | 'failed' | 'needs_human' | 'blocked' | 'cancelled' | 'paused';
  output?: {
    [k: string]: unknown | undefined;
  };
  outputSchema?: string;
  handoffs: Handoff[];
  escalations: Escalation[];
  usage: Usage;
  error?: RunError;
}
/**
 * Infrastructure failure reported by a worker; the run is re-queued or failed by the control plane.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "RunFailureReport".
 */
export interface RunFailureReport {
  workerId: string;
  error: RunError;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "WorkerHeartbeat".
 */
export interface WorkerHeartbeat {
  workerId: string;
  kind: 'agent_runtime' | 'executor';
  version: string;
  capacity: number;
  inFlight: number;
  meta?: {
    [k: string]: unknown | undefined;
  };
}
