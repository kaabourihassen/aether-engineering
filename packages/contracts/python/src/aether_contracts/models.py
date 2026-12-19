# GENERATED FILE: do not edit. Source: packages/contracts/schemas. Run `pnpm codegen`.

from __future__ import annotations

from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field


class AetherContracts(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )


class AgentRef(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    key: Annotated[str, Field(pattern="^[a-z][a-z0-9-]{1,63}$")]
    version: Annotated[str, Field(pattern="^\\d+\\.\\d+\\.\\d+$")]


class Usage(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    input_tokens: Annotated[int, Field(alias="inputTokens", ge=0)]
    output_tokens: Annotated[int, Field(alias="outputTokens", ge=0)]
    cached_input_tokens: Annotated[int, Field(alias="cachedInputTokens", ge=0)]
    cost_usd: Annotated[float, Field(alias="costUsd", ge=0.0)]
    llm_calls: Annotated[int, Field(alias="llmCalls", ge=0)]
    tool_calls: Annotated[int, Field(alias="toolCalls", ge=0)]
    duration_ms: Annotated[int, Field(alias="durationMs", ge=0)]


class Problem(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    type: str
    title: str
    status: int
    code: str
    detail: str | None = None
    errors: list[dict[str, Any]] | None = None


class AgentRunJob(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    schema_version: Annotated[Literal["1"], Field(alias="schemaVersion")] = "1"
    run_id: Annotated[UUID, Field(alias="runId")]
    traceparent: str | None = None
    idempotency_key: Annotated[str, Field(alias="idempotencyKey", min_length=1)]


class ClaimRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    worker_id: Annotated[str, Field(alias="workerId", max_length=200, min_length=1)]
    runtime_version: Annotated[
        str, Field(alias="runtimeVersion", max_length=50, min_length=1)
    ]


class RunLimits(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    max_steps: Annotated[int, Field(alias="maxSteps", ge=1)]
    max_cost_usd: Annotated[float, Field(alias="maxCostUsd", ge=0.0)]
    wall_clock_sec: Annotated[int, Field(alias="wallClockSec", ge=1)]
    max_output_tokens: Annotated[int, Field(alias="maxOutputTokens", ge=1)]


class ModelPolicy(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    primary: str
    fallback: str | None = None


class RunAgent(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    key: str
    version: str
    prompt_sha256: Annotated[str, Field(alias="promptSha256", pattern="^[a-f0-9]{64}$")]
    output_schema: Annotated[str, Field(alias="outputSchema")]
    model_policy: Annotated[ModelPolicy, Field(alias="modelPolicy")]


class RunSpec(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    run_id: Annotated[UUID, Field(alias="runId")]
    attempt: Annotated[int, Field(ge=1)]
    resume_from_checkpoint: Annotated[bool, Field(alias="resumeFromCheckpoint")]
    agent: RunAgent
    project_id: Annotated[UUID | None, Field(alias="projectId")] = None
    task_id: Annotated[UUID | None, Field(alias="taskId")] = None
    workspace_id: Annotated[UUID | None, Field(alias="workspaceId")] = None
    purpose: Annotated[str, Field(min_length=1)]
    input: dict[str, Any]
    limits: RunLimits
    allowed_tools: Annotated[list[str], Field(alias="allowedTools")]


class Lease(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    expires_at: Annotated[AwareDatetime, Field(alias="expiresAt")]
    heartbeat_interval_sec: Annotated[int, Field(alias="heartbeatIntervalSec", ge=1)]


class ClaimResponse(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    run: RunSpec
    capability_token: Annotated[str, Field(alias="capabilityToken")]
    lease: Lease


class HeartbeatRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    step: Annotated[int, Field(ge=0)]
    usage_so_far: Annotated[Usage, Field(alias="usageSoFar")]
    status: Literal["running", "waiting_tool"]


class HeartbeatResponse(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    directive: Literal["continue", "pause", "cancel"]
    lease: Lease
    capability_token: Annotated[str | None, Field(alias="capabilityToken")] = None


class LlmCallEvent(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    event_id: Annotated[UUID, Field(alias="eventId")]
    at: AwareDatetime
    step: Annotated[int, Field(ge=0)]
    type: Literal["llm_call"] = "llm_call"
    model: str
    usage: Usage
    latency_ms: Annotated[int, Field(alias="latencyMs", ge=0)]
    stop_reason: Annotated[str, Field(alias="stopReason")]
    langfuse_observation_id: Annotated[
        str | None, Field(alias="langfuseObservationId")
    ] = None


class ToolCallStartedEvent(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    event_id: Annotated[UUID, Field(alias="eventId")]
    at: AwareDatetime
    step: Annotated[int, Field(ge=0)]
    type: Literal["tool_call_started"] = "tool_call_started"
    tool_call_id: Annotated[UUID, Field(alias="toolCallId")]
    tool: str
    input_digest: Annotated[str, Field(alias="inputDigest")]


class ToolCallFinishedEvent(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    event_id: Annotated[UUID, Field(alias="eventId")]
    at: AwareDatetime
    step: Annotated[int, Field(ge=0)]
    type: Literal["tool_call_finished"] = "tool_call_finished"
    tool_call_id: Annotated[UUID, Field(alias="toolCallId")]
    ok: bool
    error_code: Annotated[str | None, Field(alias="errorCode")] = None
    duration_ms: Annotated[int, Field(alias="durationMs", ge=0)]
    output_preview: Annotated[str, Field(alias="outputPreview", max_length=4000)]


class MessageEvent(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    event_id: Annotated[UUID, Field(alias="eventId")]
    at: AwareDatetime
    step: Annotated[int, Field(ge=0)]
    type: Literal["message"] = "message"
    role: Literal["assistant"] = "assistant"
    text: Annotated[str, Field(max_length=20000)]


class NodeEvent(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    event_id: Annotated[UUID, Field(alias="eventId")]
    at: AwareDatetime
    step: Annotated[int, Field(ge=0)]
    type: Literal["node"] = "node"
    node: str
    phase: Literal["enter", "exit"]


class DiagnosticEvent(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    event_id: Annotated[UUID, Field(alias="eventId")]
    at: AwareDatetime
    step: Annotated[int, Field(ge=0)]
    type: Literal["warning", "error"]
    code: str
    message: Annotated[str, Field(max_length=4000)]


class RunEventBatch(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    events: Annotated[
        list[
            LlmCallEvent
            | ToolCallStartedEvent
            | ToolCallFinishedEvent
            | MessageEvent
            | NodeEvent
            | DiagnosticEvent
        ],
        Field(max_length=500, min_length=1),
    ]


class Handoff(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    to_role: Annotated[str, Field(alias="toRole")]
    task_id: Annotated[UUID | None, Field(alias="taskId")] = None
    summary: Annotated[str, Field(max_length=500)]
    details: Annotated[str, Field(max_length=20000)]


class Escalation(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    severity: Literal["info", "blocking"]
    audience: Literal["project-manager", "product-owner", "tech-lead"]
    question: Annotated[str, Field(max_length=2000)]
    context: Annotated[str, Field(max_length=20000)]
    options: list[str] | None = None


class RunError(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    class_: Annotated[
        Literal[
            "TRANSIENT_INFRA",
            "LIMIT_EXCEEDED",
            "OUTPUT_SCHEMA_VIOLATION",
            "POLICY_DENIED",
            "AGENT_BLOCKED",
            "FATAL",
        ],
        Field(alias="class"),
    ]
    code: str
    message: Annotated[str, Field(max_length=4000)]


class AgentRunResult(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    schema_version: Annotated[Literal["1"], Field(alias="schemaVersion")] = "1"
    status: Literal[
        "succeeded", "failed", "needs_human", "blocked", "cancelled", "paused"
    ]
    output: dict[str, Any] | None = None
    output_schema: Annotated[str | None, Field(alias="outputSchema")] = None
    handoffs: list[Handoff]
    escalations: list[Escalation]
    usage: Usage
    error: RunError | None = None


class RunFailureReport(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    worker_id: Annotated[str, Field(alias="workerId")]
    error: RunError


class WorkerHeartbeat(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    worker_id: Annotated[str, Field(alias="workerId", max_length=200, min_length=1)]
    kind: Literal["agent_runtime", "executor"]
    version: str
    capacity: Annotated[int, Field(ge=0)]
    in_flight: Annotated[int, Field(alias="inFlight", ge=0)]
    meta: dict[str, Any] | None = None
