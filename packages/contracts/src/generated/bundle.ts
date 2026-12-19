/* eslint-disable */
// GENERATED FILE: do not edit. Source: packages/contracts/schemas. Run `pnpm codegen`.

export const contractsBundle = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "aether://contracts/bundle",
  "title": "AetherContracts",
  "type": "object",
  "$defs": {
    "Uuid": {
      "type": "string",
      "format": "uuid"
    },
    "IsoDateTime": {
      "type": "string",
      "format": "date-time"
    },
    "AgentRef": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "key",
        "version"
      ],
      "properties": {
        "key": {
          "type": "string",
          "pattern": "^[a-z][a-z0-9-]{1,63}$"
        },
        "version": {
          "type": "string",
          "pattern": "^\\d+\\.\\d+\\.\\d+$"
        }
      }
    },
    "Usage": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "inputTokens",
        "outputTokens",
        "cachedInputTokens",
        "costUsd",
        "llmCalls",
        "toolCalls",
        "durationMs"
      ],
      "properties": {
        "inputTokens": {
          "type": "integer",
          "minimum": 0
        },
        "outputTokens": {
          "type": "integer",
          "minimum": 0
        },
        "cachedInputTokens": {
          "type": "integer",
          "minimum": 0
        },
        "costUsd": {
          "type": "number",
          "minimum": 0
        },
        "llmCalls": {
          "type": "integer",
          "minimum": 0
        },
        "toolCalls": {
          "type": "integer",
          "minimum": 0
        },
        "durationMs": {
          "type": "integer",
          "minimum": 0
        }
      }
    },
    "Problem": {
      "description": "RFC 9457 problem details with a stable Aether error code.",
      "type": "object",
      "additionalProperties": true,
      "required": [
        "type",
        "title",
        "status",
        "code"
      ],
      "properties": {
        "type": {
          "type": "string"
        },
        "title": {
          "type": "string"
        },
        "status": {
          "type": "integer"
        },
        "code": {
          "type": "string"
        },
        "detail": {
          "type": "string"
        },
        "errors": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": true
          }
        }
      }
    },
    "AgentRunJob": {
      "description": "BullMQ job payload on queue agent-runs. Identifiers only: no prompts, no secrets.",
      "type": "object",
      "additionalProperties": false,
      "required": [
        "schemaVersion",
        "runId",
        "idempotencyKey"
      ],
      "properties": {
        "schemaVersion": {
          "const": "1"
        },
        "runId": {
          "$ref": "#/$defs/Uuid"
        },
        "traceparent": {
          "type": "string"
        },
        "idempotencyKey": {
          "type": "string",
          "minLength": 1
        }
      }
    },
    "ClaimRequest": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "workerId",
        "runtimeVersion"
      ],
      "properties": {
        "workerId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "runtimeVersion": {
          "type": "string",
          "minLength": 1,
          "maxLength": 50
        }
      }
    },
    "RunLimits": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "maxSteps",
        "maxCostUsd",
        "wallClockSec",
        "maxOutputTokens"
      ],
      "properties": {
        "maxSteps": {
          "type": "integer",
          "minimum": 1
        },
        "maxCostUsd": {
          "type": "number",
          "minimum": 0
        },
        "wallClockSec": {
          "type": "integer",
          "minimum": 1
        },
        "maxOutputTokens": {
          "type": "integer",
          "minimum": 1
        }
      }
    },
    "RunAgent": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "key",
        "version",
        "promptSha256",
        "outputSchema",
        "modelPolicy"
      ],
      "properties": {
        "key": {
          "type": "string"
        },
        "version": {
          "type": "string"
        },
        "promptSha256": {
          "type": "string",
          "pattern": "^[a-f0-9]{64}$"
        },
        "outputSchema": {
          "type": "string"
        },
        "modelPolicy": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "primary"
          ],
          "properties": {
            "primary": {
              "type": "string"
            },
            "fallback": {
              "type": "string"
            }
          }
        }
      }
    },
    "RunSpec": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "runId",
        "attempt",
        "resumeFromCheckpoint",
        "agent",
        "purpose",
        "input",
        "limits",
        "allowedTools"
      ],
      "properties": {
        "runId": {
          "$ref": "#/$defs/Uuid"
        },
        "attempt": {
          "type": "integer",
          "minimum": 1
        },
        "resumeFromCheckpoint": {
          "type": "boolean"
        },
        "agent": {
          "$ref": "#/$defs/RunAgent"
        },
        "projectId": {
          "$ref": "#/$defs/Uuid"
        },
        "taskId": {
          "$ref": "#/$defs/Uuid"
        },
        "workspaceId": {
          "$ref": "#/$defs/Uuid"
        },
        "purpose": {
          "type": "string",
          "minLength": 1
        },
        "input": {
          "type": "object",
          "additionalProperties": true
        },
        "limits": {
          "$ref": "#/$defs/RunLimits"
        },
        "allowedTools": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      }
    },
    "Lease": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "expiresAt",
        "heartbeatIntervalSec"
      ],
      "properties": {
        "expiresAt": {
          "$ref": "#/$defs/IsoDateTime"
        },
        "heartbeatIntervalSec": {
          "type": "integer",
          "minimum": 1
        }
      }
    },
    "ClaimResponse": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "run",
        "capabilityToken",
        "lease"
      ],
      "properties": {
        "run": {
          "$ref": "#/$defs/RunSpec"
        },
        "capabilityToken": {
          "type": "string"
        },
        "lease": {
          "$ref": "#/$defs/Lease"
        }
      }
    },
    "HeartbeatRequest": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "step",
        "usageSoFar",
        "status"
      ],
      "properties": {
        "step": {
          "type": "integer",
          "minimum": 0
        },
        "usageSoFar": {
          "$ref": "#/$defs/Usage"
        },
        "status": {
          "enum": [
            "running",
            "waiting_tool"
          ]
        }
      }
    },
    "HeartbeatResponse": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "directive",
        "lease"
      ],
      "properties": {
        "directive": {
          "enum": [
            "continue",
            "pause",
            "cancel"
          ]
        },
        "lease": {
          "$ref": "#/$defs/Lease"
        },
        "capabilityToken": {
          "type": "string"
        }
      }
    },
    "LlmCallEvent": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "eventId",
        "at",
        "step",
        "type",
        "model",
        "usage",
        "latencyMs",
        "stopReason"
      ],
      "properties": {
        "eventId": {
          "$ref": "#/$defs/Uuid"
        },
        "at": {
          "$ref": "#/$defs/IsoDateTime"
        },
        "step": {
          "type": "integer",
          "minimum": 0
        },
        "type": {
          "const": "llm_call"
        },
        "model": {
          "type": "string"
        },
        "usage": {
          "$ref": "#/$defs/Usage"
        },
        "latencyMs": {
          "type": "integer",
          "minimum": 0
        },
        "stopReason": {
          "type": "string"
        },
        "langfuseObservationId": {
          "type": "string"
        }
      }
    },
    "ToolCallStartedEvent": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "eventId",
        "at",
        "step",
        "type",
        "toolCallId",
        "tool",
        "inputDigest"
      ],
      "properties": {
        "eventId": {
          "$ref": "#/$defs/Uuid"
        },
        "at": {
          "$ref": "#/$defs/IsoDateTime"
        },
        "step": {
          "type": "integer",
          "minimum": 0
        },
        "type": {
          "const": "tool_call_started"
        },
        "toolCallId": {
          "$ref": "#/$defs/Uuid"
        },
        "tool": {
          "type": "string"
        },
        "inputDigest": {
          "type": "string"
        }
      }
    },
    "ToolCallFinishedEvent": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "eventId",
        "at",
        "step",
        "type",
        "toolCallId",
        "ok",
        "durationMs",
        "outputPreview"
      ],
      "properties": {
        "eventId": {
          "$ref": "#/$defs/Uuid"
        },
        "at": {
          "$ref": "#/$defs/IsoDateTime"
        },
        "step": {
          "type": "integer",
          "minimum": 0
        },
        "type": {
          "const": "tool_call_finished"
        },
        "toolCallId": {
          "$ref": "#/$defs/Uuid"
        },
        "ok": {
          "type": "boolean"
        },
        "errorCode": {
          "type": "string"
        },
        "durationMs": {
          "type": "integer",
          "minimum": 0
        },
        "outputPreview": {
          "type": "string",
          "maxLength": 4000
        }
      }
    },
    "MessageEvent": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "eventId",
        "at",
        "step",
        "type",
        "role",
        "text"
      ],
      "properties": {
        "eventId": {
          "$ref": "#/$defs/Uuid"
        },
        "at": {
          "$ref": "#/$defs/IsoDateTime"
        },
        "step": {
          "type": "integer",
          "minimum": 0
        },
        "type": {
          "const": "message"
        },
        "role": {
          "const": "assistant"
        },
        "text": {
          "type": "string",
          "maxLength": 20000
        }
      }
    },
    "NodeEvent": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "eventId",
        "at",
        "step",
        "type",
        "node",
        "phase"
      ],
      "properties": {
        "eventId": {
          "$ref": "#/$defs/Uuid"
        },
        "at": {
          "$ref": "#/$defs/IsoDateTime"
        },
        "step": {
          "type": "integer",
          "minimum": 0
        },
        "type": {
          "const": "node"
        },
        "node": {
          "type": "string"
        },
        "phase": {
          "enum": [
            "enter",
            "exit"
          ]
        }
      }
    },
    "DiagnosticEvent": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "eventId",
        "at",
        "step",
        "type",
        "code",
        "message"
      ],
      "properties": {
        "eventId": {
          "$ref": "#/$defs/Uuid"
        },
        "at": {
          "$ref": "#/$defs/IsoDateTime"
        },
        "step": {
          "type": "integer",
          "minimum": 0
        },
        "type": {
          "enum": [
            "warning",
            "error"
          ]
        },
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string",
          "maxLength": 4000
        }
      }
    },
    "RunEvent": {
      "oneOf": [
        {
          "$ref": "#/$defs/LlmCallEvent"
        },
        {
          "$ref": "#/$defs/ToolCallStartedEvent"
        },
        {
          "$ref": "#/$defs/ToolCallFinishedEvent"
        },
        {
          "$ref": "#/$defs/MessageEvent"
        },
        {
          "$ref": "#/$defs/NodeEvent"
        },
        {
          "$ref": "#/$defs/DiagnosticEvent"
        }
      ]
    },
    "RunEventBatch": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "events"
      ],
      "properties": {
        "events": {
          "type": "array",
          "minItems": 1,
          "maxItems": 500,
          "items": {
            "$ref": "#/$defs/RunEvent"
          }
        }
      }
    },
    "Handoff": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "toRole",
        "summary",
        "details"
      ],
      "properties": {
        "toRole": {
          "type": "string"
        },
        "taskId": {
          "$ref": "#/$defs/Uuid"
        },
        "summary": {
          "type": "string",
          "maxLength": 500
        },
        "details": {
          "type": "string",
          "maxLength": 20000
        }
      }
    },
    "Escalation": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "severity",
        "audience",
        "question",
        "context"
      ],
      "properties": {
        "severity": {
          "enum": [
            "info",
            "blocking"
          ]
        },
        "audience": {
          "enum": [
            "project-manager",
            "product-owner",
            "tech-lead"
          ]
        },
        "question": {
          "type": "string",
          "maxLength": 2000
        },
        "context": {
          "type": "string",
          "maxLength": 20000
        },
        "options": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      }
    },
    "RunError": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "class",
        "code",
        "message"
      ],
      "properties": {
        "class": {
          "enum": [
            "TRANSIENT_INFRA",
            "LIMIT_EXCEEDED",
            "OUTPUT_SCHEMA_VIOLATION",
            "POLICY_DENIED",
            "AGENT_BLOCKED",
            "FATAL"
          ]
        },
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string",
          "maxLength": 4000
        }
      }
    },
    "AgentRunResult": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "schemaVersion",
        "status",
        "handoffs",
        "escalations",
        "usage"
      ],
      "properties": {
        "schemaVersion": {
          "const": "1"
        },
        "status": {
          "enum": [
            "succeeded",
            "failed",
            "needs_human",
            "blocked",
            "cancelled",
            "paused"
          ]
        },
        "output": {
          "type": "object",
          "additionalProperties": true
        },
        "outputSchema": {
          "type": "string"
        },
        "handoffs": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Handoff"
          }
        },
        "escalations": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Escalation"
          }
        },
        "usage": {
          "$ref": "#/$defs/Usage"
        },
        "error": {
          "$ref": "#/$defs/RunError"
        }
      }
    },
    "RunFailureReport": {
      "description": "Infrastructure failure reported by a worker; the run is re-queued or failed by the control plane.",
      "type": "object",
      "additionalProperties": false,
      "required": [
        "workerId",
        "error"
      ],
      "properties": {
        "workerId": {
          "type": "string"
        },
        "error": {
          "$ref": "#/$defs/RunError"
        }
      }
    },
    "WorkerHeartbeat": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "workerId",
        "kind",
        "version",
        "capacity",
        "inFlight"
      ],
      "properties": {
        "workerId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "kind": {
          "enum": [
            "agent_runtime",
            "executor"
          ]
        },
        "version": {
          "type": "string"
        },
        "capacity": {
          "type": "integer",
          "minimum": 0
        },
        "inFlight": {
          "type": "integer",
          "minimum": 0
        },
        "meta": {
          "type": "object",
          "additionalProperties": true
        }
      }
    }
  }
} as const;
