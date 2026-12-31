/* eslint-disable */
// GENERATED FILE: do not edit. Source: packages/contracts/schemas. Run `pnpm codegen`.

export const contractsBundle = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "aether://contracts/bundle",
  "title": "AetherContracts",
  "type": "object",
  "$defs": {
    "AgentDefinition": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "key",
        "version",
        "display_name",
        "role_class",
        "identity",
        "prompt",
        "model_policy",
        "limits",
        "output_schema",
        "tools",
        "activation",
        "concurrency"
      ],
      "properties": {
        "key": {
          "type": "string",
          "pattern": "^[a-z][a-z0-9-]{1,63}$"
        },
        "version": {
          "type": "string",
          "pattern": "^\\d+\\.\\d+\\.\\d+$"
        },
        "display_name": {
          "type": "string",
          "minLength": 1
        },
        "role_class": {
          "enum": [
            "management",
            "developer",
            "reviewer",
            "qa",
            "security",
            "release",
            "system"
          ]
        },
        "identity": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "git_author_name",
            "github_marker"
          ],
          "properties": {
            "git_author_name": {
              "type": "string"
            },
            "github_marker": {
              "type": "string"
            }
          }
        },
        "prompt": {
          "type": "string",
          "pattern": "^prompts/[a-z0-9-]+\\.md$"
        },
        "model_policy": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "primary"
          ],
          "properties": {
            "primary": {
              "enum": [
                "reasoning-high",
                "coding",
                "fast",
                "none"
              ]
            },
            "fallback": {
              "enum": [
                "reasoning-high",
                "coding",
                "fast",
                "none"
              ]
            }
          }
        },
        "limits": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "max_steps",
            "max_cost_usd",
            "wall_clock_s",
            "max_output_tokens"
          ],
          "properties": {
            "max_steps": {
              "type": "integer",
              "minimum": 1
            },
            "max_cost_usd": {
              "type": "number",
              "minimum": 0
            },
            "wall_clock_s": {
              "type": "integer",
              "minimum": 1
            },
            "max_output_tokens": {
              "type": "integer",
              "minimum": 1
            }
          }
        },
        "input_schema": {
          "type": "string"
        },
        "output_schema": {
          "type": "string",
          "pattern": "^outputs/[A-Za-z]+@1$"
        },
        "purposes": {
          "type": "object",
          "additionalProperties": {
            "type": "string",
            "pattern": "^outputs/[A-Za-z]+@1$"
          }
        },
        "tools": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "activation": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "on"
            ],
            "properties": {
              "on": {
                "type": "string"
              },
              "when": {
                "type": "object",
                "additionalProperties": {
                  "type": "string"
                }
              }
            }
          }
        },
        "concurrency": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "max_per_project"
          ],
          "properties": {
            "max_per_project": {
              "type": "integer",
              "minimum": 1
            }
          }
        }
      }
    },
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
        "cacheWriteTokens": {
          "type": "integer",
          "minimum": 0,
          "description": "Input tokens written to the prompt cache (IN-19: charged at 1.25 x the input rate)"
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
    "GitSha": {
      "type": "string",
      "pattern": "^[0-9a-f]{40}$"
    },
    "WorkspacePath": {
      "type": "string",
      "description": "A path relative to the worktree root, POSIX separators. The executor resolves it and refuses anything outside the worktree.",
      "minLength": 1,
      "maxLength": 4096
    },
    "SandboxImageName": {
      "type": "string",
      "enum": [
        "node",
        "python",
        "polyglot"
      ]
    },
    "Argv": {
      "type": "array",
      "minItems": 1,
      "maxItems": 100,
      "items": {
        "type": "string",
        "minLength": 1,
        "maxLength": 4096
      }
    },
    "ExecutionSuite": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "argv"
      ],
      "properties": {
        "argv": {
          "$ref": "#/$defs/Argv"
        },
        "timeoutSec": {
          "type": "integer",
          "minimum": 1,
          "maximum": 3600
        },
        "requires": {
          "type": "string",
          "minLength": 1,
          "maxLength": 500,
          "pattern": "^(?!/)(?!(.*/)?\\.\\.(/|$))[A-Za-z0-9._/-]+$",
          "description": "IN-148: a repository-relative file the suite applies to. At a head without it the executor runs the fresh tree and install but not the suite, and records a notApplicable run (a Python service's pyproject.toml before the task that creates it lands, say)."
        }
      }
    },
    "ExecutionProfile": {
      "type": "object",
      "description": "Per-repository execution profile (doc 08 repositories.execution_profile, doc 11 §4).",
      "additionalProperties": false,
      "required": [
        "sandboxImage",
        "suites"
      ],
      "properties": {
        "sandboxImage": {
          "$ref": "#/$defs/SandboxImageName"
        },
        "install": {
          "description": "IN-126: one lockfile-respecting install command, or 1-5 of them run in order.",
          "oneOf": [
            {
              "$ref": "#/$defs/InstallCommand"
            },
            {
              "type": "array",
              "minItems": 1,
              "maxItems": 5,
              "items": {
                "$ref": "#/$defs/InstallCommand"
              }
            }
          ]
        },
        "suites": {
          "type": "object",
          "maxProperties": 20,
          "patternProperties": {
            "^[a-z][a-z0-9-]{0,31}$": {
              "$ref": "#/$defs/ExecutionSuite"
            }
          },
          "additionalProperties": false
        },
        "egressAllowlist": {
          "type": "array",
          "maxItems": 50,
          "items": {
            "type": "string",
            "pattern": "^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$",
            "maxLength": 253
          }
        },
        "allowShell": {
          "type": "boolean"
        },
        "limits": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "cpus": {
              "type": "number",
              "minimum": 0.5,
              "maximum": 8
            },
            "memoryMb": {
              "type": "integer",
              "minimum": 512,
              "maximum": 16384
            },
            "pidsLimit": {
              "type": "integer",
              "minimum": 64,
              "maximum": 4096
            }
          }
        }
      }
    },
    "WorkspaceMode": {
      "type": "string",
      "enum": [
        "write",
        "read_only"
      ]
    },
    "WorkspaceProvisionRequest": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "workspaceId",
        "repositoryId",
        "projectId",
        "cloneUrl",
        "baseRef",
        "branch",
        "mode",
        "executionProfile"
      ],
      "properties": {
        "workspaceId": {
          "$ref": "#/$defs/Uuid"
        },
        "repositoryId": {
          "$ref": "#/$defs/Uuid"
        },
        "projectId": {
          "$ref": "#/$defs/Uuid"
        },
        "cloneUrl": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2000
        },
        "baseRef": {
          "type": "string",
          "minLength": 1,
          "maxLength": 255
        },
        "branch": {
          "type": "string",
          "maxLength": 100,
          "pattern": "^(aether/[a-z0-9][a-z0-9._-]{0,99}|(feature|bugfix|infrastructure)/[A-Z][A-Z0-9]{1,9}-[0-9]+-[a-z0-9]+(-[a-z0-9]+)*)$",
          "description": "IN-77: the platform branch (doc 10 §5); workspaces provisioned before M4b keep the aether/ form."
        },
        "token": {
          "type": "string",
          "minLength": 20,
          "maxLength": 512,
          "description": "IN-78: a short-lived contents:read installation token for fetching a private GitHub repository. Never stored or logged."
        },
        "mode": {
          "$ref": "#/$defs/WorkspaceMode"
        },
        "executionProfile": {
          "$ref": "#/$defs/ExecutionProfile",
          "description": "Snapshot of the repository's profile at provisioning; the executor applies it to every exec of this workspace."
        },
        "taskKey": {
          "type": "string",
          "pattern": "^[A-Z][A-Z0-9]{1,9}-[0-9]{1,9}$",
          "description": "The task's key (e.g. AE-142), for the Aether-Task commit trailer (doc 10 §6)."
        }
      }
    },
    "WorkspaceProvisionResult": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "workspaceId",
        "branch",
        "baseSha",
        "hostPath"
      ],
      "properties": {
        "workspaceId": {
          "$ref": "#/$defs/Uuid"
        },
        "branch": {
          "type": "string"
        },
        "baseSha": {
          "$ref": "#/$defs/GitSha"
        },
        "hostPath": {
          "type": "string",
          "minLength": 1
        }
      }
    },
    "WorkspaceStatus": {
      "type": "string",
      "enum": [
        "PROVISIONING",
        "READY",
        "IN_USE",
        "SUSPENDED",
        "TEARING_DOWN",
        "DELETED",
        "ERROR"
      ]
    },
    "WorkspaceStateList": {
      "type": "object",
      "description": "GET /internal/v1/workspaces (executor only): every workspace that is not DELETED, for reconciliation (doc 11 §9).",
      "additionalProperties": false,
      "required": [
        "items"
      ],
      "properties": {
        "items": {
          "type": "array",
          "maxItems": 10000,
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "workspaceId",
              "status"
            ],
            "properties": {
              "workspaceId": {
                "$ref": "#/$defs/Uuid"
              },
              "status": {
                "$ref": "#/$defs/WorkspaceStatus"
              }
            }
          }
        }
      }
    },
    "ReconciliationReport": {
      "type": "object",
      "description": "POST /internal/v1/workspaces/reconciliation: what an executor pass found (doc 11 §9). Orphan worktrees with unpushed commits or uncommitted changes are kept.",
      "additionalProperties": false,
      "required": [
        "workerId",
        "startup",
        "containersRemoved",
        "missing",
        "orphans"
      ],
      "properties": {
        "workerId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "startup": {
          "type": "boolean"
        },
        "containersRemoved": {
          "type": "integer",
          "minimum": 0
        },
        "missing": {
          "type": "array",
          "maxItems": 10000,
          "items": {
            "$ref": "#/$defs/Uuid"
          }
        },
        "orphans": {
          "type": "array",
          "maxItems": 10000,
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "workspaceId",
              "unpushedCommits",
              "dirty",
              "action"
            ],
            "properties": {
              "workspaceId": {
                "$ref": "#/$defs/Uuid"
              },
              "branch": {
                "type": "string",
                "maxLength": 255
              },
              "headSha": {
                "$ref": "#/$defs/GitSha"
              },
              "unpushedCommits": {
                "type": "integer",
                "minimum": 0
              },
              "dirty": {
                "type": "boolean"
              },
              "action": {
                "type": "string",
                "enum": [
                  "removed",
                  "kept"
                ]
              }
            }
          }
        }
      }
    },
    "FilesReadRequest": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "path"
      ],
      "properties": {
        "path": {
          "$ref": "#/$defs/WorkspacePath"
        },
        "startLine": {
          "type": "integer",
          "minimum": 1
        },
        "endLine": {
          "type": "integer",
          "minimum": 1
        }
      }
    },
    "FilesReadResult": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "content",
        "sha256",
        "totalLines"
      ],
      "properties": {
        "content": {
          "type": "string"
        },
        "sha256": {
          "type": "string",
          "pattern": "^[0-9a-f]{64}$"
        },
        "totalLines": {
          "type": "integer",
          "minimum": 0
        }
      }
    },
    "FilesWriteRequest": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "path",
        "content"
      ],
      "properties": {
        "path": {
          "$ref": "#/$defs/WorkspacePath"
        },
        "content": {
          "type": "string",
          "maxLength": 1048576
        },
        "expectedSha256": {
          "type": "string",
          "pattern": "^[0-9a-f]{64}$"
        }
      }
    },
    "FilesWriteResult": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "sha256"
      ],
      "properties": {
        "sha256": {
          "type": "string",
          "pattern": "^[0-9a-f]{64}$"
        }
      }
    },
    "FilesPatchRequest": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "unifiedDiff"
      ],
      "properties": {
        "unifiedDiff": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2097152
        }
      }
    },
    "FilesPatchResult": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "filesChanged"
      ],
      "properties": {
        "filesChanged": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      }
    },
    "FilesListRequest": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "path": {
          "$ref": "#/$defs/WorkspacePath"
        },
        "recursive": {
          "type": "boolean"
        }
      }
    },
    "FileEntry": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "path",
        "type",
        "size"
      ],
      "properties": {
        "path": {
          "type": "string"
        },
        "type": {
          "type": "string",
          "enum": [
            "file",
            "dir",
            "symlink"
          ]
        },
        "size": {
          "type": "integer",
          "minimum": 0
        }
      }
    },
    "FilesListResult": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "entries",
        "truncated"
      ],
      "properties": {
        "entries": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/FileEntry"
          }
        },
        "truncated": {
          "type": "boolean"
        }
      }
    },
    "FilesSearchRequest": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "pattern",
        "maxResults"
      ],
      "properties": {
        "pattern": {
          "type": "string",
          "minLength": 1,
          "maxLength": 500
        },
        "glob": {
          "type": "string",
          "minLength": 1,
          "maxLength": 500
        },
        "maxResults": {
          "type": "integer",
          "minimum": 1,
          "maximum": 500
        }
      }
    },
    "SearchMatch": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "path",
        "line",
        "text"
      ],
      "properties": {
        "path": {
          "type": "string"
        },
        "line": {
          "type": "integer",
          "minimum": 1
        },
        "text": {
          "type": "string"
        }
      }
    },
    "FilesSearchResult": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "matches",
        "truncated"
      ],
      "properties": {
        "matches": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/SearchMatch"
          }
        },
        "truncated": {
          "type": "boolean"
        }
      }
    },
    "Sha256": {
      "type": "string",
      "pattern": "^[0-9a-f]{64}$"
    },
    "InstallCommand": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "argv"
      ],
      "properties": {
        "argv": {
          "$ref": "#/$defs/Argv"
        }
      }
    },
    "ExecPhase": {
      "type": "string",
      "enum": [
        "build",
        "test",
        "install",
        "lock",
        "tool"
      ]
    },
    "ExecRequest": {
      "type": "object",
      "description": "POST /v1/workspaces/{id}/exec (doc 07 §6): argv only, never a shell string; the phase picks the command policy and the network.",
      "additionalProperties": false,
      "required": [
        "argv",
        "phase"
      ],
      "properties": {
        "argv": {
          "$ref": "#/$defs/Argv"
        },
        "phase": {
          "$ref": "#/$defs/ExecPhase"
        },
        "cwd": {
          "$ref": "#/$defs/WorkspacePath"
        },
        "timeoutSec": {
          "type": "integer",
          "minimum": 1,
          "maximum": 3600
        }
      }
    },
    "ExecResult": {
      "type": "object",
      "description": "Each stream is truncated at 2 MiB here; the full (redacted) output is in the artifact store under artifacts.*.",
      "additionalProperties": false,
      "required": [
        "exitCode",
        "stdout",
        "stderr",
        "truncated",
        "timedOut",
        "durationMs",
        "commandRunId",
        "artifacts"
      ],
      "properties": {
        "exitCode": {
          "type": "integer"
        },
        "stdout": {
          "type": "string"
        },
        "stderr": {
          "type": "string"
        },
        "truncated": {
          "type": "boolean"
        },
        "timedOut": {
          "type": "boolean"
        },
        "durationMs": {
          "type": "integer",
          "minimum": 0
        },
        "commandRunId": {
          "$ref": "#/$defs/Uuid"
        },
        "artifacts": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "stdout",
            "stderr"
          ],
          "properties": {
            "stdout": {
              "$ref": "#/$defs/Sha256"
            },
            "stderr": {
              "$ref": "#/$defs/Sha256"
            },
            "egress": {
              "$ref": "#/$defs/Sha256"
            }
          }
        },
        "egress": {
          "type": "object",
          "description": "Install and lock phases only: hosts the egress proxy let through and refused.",
          "additionalProperties": false,
          "required": [
            "allowed",
            "denied"
          ],
          "properties": {
            "allowed": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "denied": {
              "type": "array",
              "items": {
                "type": "string"
              }
            }
          }
        }
      }
    },
    "GitPushRequest": {
      "type": "object",
      "description": "IN-78: POST /v1/admin/workspaces/{id}/git:push (service token). The token is a contents:write installation token limited to the repository; it is used only in the push's own git process and never stored or logged.",
      "additionalProperties": false,
      "required": [
        "branch",
        "expectedLocalSha",
        "token",
        "defaultBranch",
        "protectedBranches"
      ],
      "properties": {
        "branch": {
          "type": "string",
          "minLength": 1,
          "maxLength": 100
        },
        "expectedLocalSha": {
          "type": "string",
          "pattern": "^[0-9a-f]{40}$"
        },
        "token": {
          "type": "string",
          "minLength": 20,
          "maxLength": 512
        },
        "defaultBranch": {
          "type": "string",
          "minLength": 1,
          "maxLength": 255
        },
        "protectedBranches": {
          "type": "array",
          "maxItems": 100,
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 200
          }
        },
        "approvedWorkflowFiles": {
          "type": "array",
          "maxItems": 50,
          "description": "IN-163: the workflow files the Product Owner approved (path and blob id, null for a deletion). With it the push is allowed only when the .github/workflows paths changed since the fork point, and their blobs at the head, are exactly these; the token then also carries workflows:write.",
          "items": {
            "$ref": "#/$defs/WorkflowFileRef"
          }
        }
      }
    },
    "WorkflowFileRef": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "path",
        "blobSha"
      ],
      "properties": {
        "path": {
          "type": "string",
          "minLength": 1,
          "maxLength": 500
        },
        "blobSha": {
          "type": [
            "string",
            "null"
          ],
          "pattern": "^[0-9a-f]{40}$"
        }
      }
    },
    "WorkflowChangesResult": {
      "type": "object",
      "description": "IN-163: GET /v1/admin/workspaces/{id}/workflow-changes (service token). The .github/workflows files changed between the workspace's fork point and its task branch head, read from the git object store: each file's content at the head (at most 64 KiB, null for a deletion) and the unified diff (at most 256 KiB).",
      "additionalProperties": false,
      "required": [
        "baseSha",
        "headSha",
        "files",
        "diff",
        "diffTruncated"
      ],
      "properties": {
        "baseSha": {
          "type": "string",
          "pattern": "^[0-9a-f]{40}$"
        },
        "headSha": {
          "type": "string",
          "pattern": "^[0-9a-f]{40}$"
        },
        "files": {
          "type": "array",
          "maxItems": 50,
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "path",
              "change",
              "blobSha",
              "content",
              "truncated"
            ],
            "properties": {
              "path": {
                "type": "string",
                "minLength": 1,
                "maxLength": 500
              },
              "change": {
                "type": "string",
                "enum": [
                  "added",
                  "modified",
                  "deleted"
                ]
              },
              "blobSha": {
                "type": [
                  "string",
                  "null"
                ],
                "pattern": "^[0-9a-f]{40}$"
              },
              "content": {
                "type": [
                  "string",
                  "null"
                ],
                "maxLength": 65536
              },
              "truncated": {
                "type": "boolean"
              }
            }
          }
        },
        "diff": {
          "type": "string",
          "maxLength": 262144
        },
        "diffTruncated": {
          "type": "boolean"
        }
      }
    },
    "GitPushResult": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "remoteSha",
        "created"
      ],
      "properties": {
        "remoteSha": {
          "type": "string",
          "pattern": "^[0-9a-f]{40}$"
        },
        "created": {
          "type": "boolean",
          "description": "false when the remote branch was already at remoteSha"
        }
      }
    },
    "GitStatusResult": {
      "type": "object",
      "description": "POST /v1/workspaces/{id}/git:status (ws.git_status). files holds porcelain v1 codes, at most 5000 entries.",
      "additionalProperties": false,
      "required": [
        "branch",
        "headSha",
        "baseSha",
        "ahead",
        "dirty",
        "files",
        "truncated"
      ],
      "properties": {
        "branch": {
          "type": "string",
          "minLength": 1,
          "maxLength": 255
        },
        "headSha": {
          "$ref": "#/$defs/GitSha"
        },
        "baseSha": {
          "$ref": "#/$defs/GitSha"
        },
        "ahead": {
          "type": "integer",
          "minimum": 0
        },
        "dirty": {
          "type": "boolean"
        },
        "files": {
          "type": "array",
          "maxItems": 5000,
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "path",
              "status"
            ],
            "properties": {
              "path": {
                "type": "string",
                "minLength": 1,
                "maxLength": 4096
              },
              "status": {
                "type": "string",
                "pattern": "^[ MADRCU?!T]{2}$"
              }
            }
          }
        },
        "truncated": {
          "type": "boolean"
        },
        "mergeConflicts": {
          "type": "array",
          "maxItems": 50,
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 4096
          },
          "description": "IN-149: present while a merge of the default branch the platform started is in progress: the paths still unmerged in the index (resolve them, then commit; the commit is the merge commit)."
        }
      }
    },
    "GitDiffRequest": {
      "type": "object",
      "description": "POST /v1/workspaces/{id}/git:diff (ws.git_diff): the worktree against the workspace's base, HEAD, or a commit.",
      "additionalProperties": false,
      "required": [
        "against"
      ],
      "properties": {
        "against": {
          "anyOf": [
            {
              "enum": [
                "base",
                "HEAD"
              ]
            },
            {
              "$ref": "#/$defs/GitSha"
            }
          ]
        }
      }
    },
    "GitDiffResult": {
      "type": "object",
      "description": "The diff is cut at 1 MiB (truncated).",
      "additionalProperties": false,
      "required": [
        "diff",
        "truncated",
        "stats"
      ],
      "properties": {
        "diff": {
          "type": "string"
        },
        "truncated": {
          "type": "boolean"
        },
        "stats": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "filesChanged",
            "insertions",
            "deletions"
          ],
          "properties": {
            "filesChanged": {
              "type": "integer",
              "minimum": 0
            },
            "insertions": {
              "type": "integer",
              "minimum": 0
            },
            "deletions": {
              "type": "integer",
              "minimum": 0
            }
          }
        }
      }
    },
    "GitCommitRequest": {
      "type": "object",
      "description": "POST /v1/workspaces/{id}/git:commit (ws.git_commit). The executor adds the Aether-* trailers; paths default to every change.",
      "additionalProperties": false,
      "required": [
        "message"
      ],
      "properties": {
        "message": {
          "type": "string",
          "minLength": 1,
          "maxLength": 10000
        },
        "paths": {
          "type": "array",
          "minItems": 1,
          "maxItems": 1000,
          "items": {
            "$ref": "#/$defs/WorkspacePath"
          }
        }
      }
    },
    "GitCommitResult": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "sha"
      ],
      "properties": {
        "sha": {
          "$ref": "#/$defs/GitSha"
        }
      }
    },
    "RunSuiteRequest": {
      "type": "object",
      "description": "POST /v1/workspaces/{id}/qa:run-suite (qa.run_suite): a suite name from the execution profile; the command line is the profile's. IN-160: suite `file-check` is built in: with fileCheck, it reads that file in the committed HEAD and passes when a line contains the text (for criteria about what a file says).",
      "additionalProperties": false,
      "required": [
        "suite"
      ],
      "properties": {
        "suite": {
          "type": "string",
          "pattern": "^[a-z][a-z0-9-]{0,31}$"
        },
        "fresh": {
          "type": "boolean",
          "description": "Remove the gitignored files and run the profile's install before the suite (M3d, I3); absent means true. false skips both; the record then says freshInstall=false."
        },
        "fileCheck": {
          "type": "object",
          "description": "IN-160: only with suite `file-check`. The record exits 0 when a line of `path` in HEAD contains `contains` (exact text, not a pattern), else 1; its stdout lists the matching lines with tokens masked. An uncommitted file is not in HEAD.",
          "additionalProperties": false,
          "required": [
            "path",
            "contains"
          ],
          "properties": {
            "path": {
              "$ref": "#/$defs/WorkspacePath"
            },
            "contains": {
              "type": "string",
              "minLength": 1,
              "maxLength": 500
            }
          }
        }
      }
    },
    "ArtifactRef": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "sha256",
        "sizeBytes",
        "storagePath"
      ],
      "properties": {
        "sha256": {
          "$ref": "#/$defs/Sha256"
        },
        "sizeBytes": {
          "type": "integer",
          "minimum": 0
        },
        "storagePath": {
          "type": "string",
          "pattern": "^artifacts/[0-9]{4}/[0-9]{2}/[0-9a-f]{64}$",
          "description": "Where the executor's store holds it, relative to the data volume (content-addressed, so possibly an earlier month than the run)."
        }
      }
    },
    "TestRunRecord": {
      "type": "object",
      "description": "Evidence (doc 07 §6, doc 11 §8): made by the executor from the real process result and HMAC-SHA256-signed over its canonical JSON without executorSignature. dirty=true is not acceptable as evidence.",
      "additionalProperties": false,
      "required": [
        "id",
        "workspaceId",
        "runId",
        "headSha",
        "suite",
        "argv",
        "sandboxImage",
        "startedAt",
        "durationMs",
        "exitCode",
        "timedOut",
        "dirty",
        "scriptsChanged",
        "freshInstall",
        "artifacts",
        "executorSignature"
      ],
      "properties": {
        "id": {
          "$ref": "#/$defs/Uuid"
        },
        "workspaceId": {
          "$ref": "#/$defs/Uuid"
        },
        "runId": {
          "$ref": "#/$defs/Uuid"
        },
        "headSha": {
          "$ref": "#/$defs/GitSha"
        },
        "suite": {
          "type": "string",
          "pattern": "^[a-z][a-z0-9-]{0,31}$"
        },
        "argv": {
          "$ref": "#/$defs/Argv"
        },
        "sandboxImage": {
          "type": "string",
          "minLength": 1,
          "maxLength": 255
        },
        "startedAt": {
          "type": "string",
          "format": "date-time"
        },
        "durationMs": {
          "type": "integer",
          "minimum": 0
        },
        "exitCode": {
          "type": "integer"
        },
        "timedOut": {
          "type": "boolean"
        },
        "dirty": {
          "type": "boolean",
          "description": "Uncommitted changes at start or end, or HEAD moved during the run."
        },
        "scriptsChanged": {
          "type": "boolean",
          "description": "package.json scripts differ from the workspace's base: the suite's command may not be what it was. False when the base has no package.json (IN-135: see scriptsCreated)."
        },
        "scriptsCreated": {
          "type": "boolean",
          "description": "IN-135: the base has no package.json and HEAD's has scripts: this branch defines the suite's command, which reviewers must read. Absent on older records (false)."
        },
        "notApplicable": {
          "type": "boolean",
          "description": "IN-148: the suite's `requires` file is not in this head, so its command was not run (the fresh tree and install were). It satisfies a green-suites check; it is never evidence that a criterion holds."
        },
        "freshInstall": {
          "type": "boolean",
          "description": "The gitignored files were removed and the profile's install exited 0 in this call, before the suite: a tampered node_modules (or any ignored file) cannot have shaped the result."
        },
        "artifacts": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "stdout",
            "stderr"
          ],
          "properties": {
            "stdout": {
              "$ref": "#/$defs/ArtifactRef"
            },
            "stderr": {
              "$ref": "#/$defs/ArtifactRef"
            }
          }
        },
        "executorSignature": {
          "type": "string",
          "pattern": "^[0-9a-f]{64}$"
        }
      }
    },
    "ScannerName": {
      "enum": [
        "gitleaks",
        "semgrep",
        "osv-scanner"
      ]
    },
    "SecurityScanRequest": {
      "type": "object",
      "description": "POST /v1/workspaces/{id}/security:scan (security.scan, M5c IN-101): runs the named scanners (absent: every scanner this executor is configured with) on the committed HEAD tree.",
      "additionalProperties": false,
      "properties": {
        "scanners": {
          "type": "array",
          "minItems": 1,
          "maxItems": 3,
          "uniqueItems": true,
          "items": {
            "$ref": "#/$defs/ScannerName"
          }
        }
      }
    },
    "ScannerFinding": {
      "type": "object",
      "description": "One normalised scanner finding. It names the rule and the location, never a secret (gitleaks runs with --redact; semgrep's matched lines are dropped).",
      "additionalProperties": false,
      "required": [
        "ruleId",
        "severity",
        "title"
      ],
      "properties": {
        "ruleId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "severity": {
          "enum": [
            "CRITICAL",
            "HIGH",
            "MEDIUM",
            "LOW"
          ]
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 500
        },
        "file": {
          "type": "string",
          "maxLength": 1024
        },
        "line": {
          "type": "integer",
          "minimum": 1
        },
        "cwe": {
          "type": "string",
          "pattern": "^CWE-[0-9]{1,5}$"
        }
      }
    },
    "ScannerRunRecord": {
      "type": "object",
      "description": "Evidence (M5c IN-102; doc 05 §5.9 scanner output is evidence): one scanner's run on the committed HEAD tree, made by the executor and HMAC-SHA256-signed like TestRunRecord. Only status ok is evidence of a clean or findings-bearing scan.",
      "additionalProperties": false,
      "required": [
        "id",
        "workspaceId",
        "runId",
        "headSha",
        "scanner",
        "version",
        "startedAt",
        "durationMs",
        "status",
        "findings",
        "artifacts",
        "executorSignature"
      ],
      "properties": {
        "id": {
          "$ref": "#/$defs/Uuid"
        },
        "workspaceId": {
          "$ref": "#/$defs/Uuid"
        },
        "runId": {
          "$ref": "#/$defs/Uuid"
        },
        "headSha": {
          "$ref": "#/$defs/GitSha"
        },
        "scanner": {
          "$ref": "#/$defs/ScannerName"
        },
        "version": {
          "type": "string",
          "maxLength": 64
        },
        "startedAt": {
          "type": "string",
          "format": "date-time"
        },
        "durationMs": {
          "type": "integer",
          "minimum": 0
        },
        "exitCode": {
          "type": "integer"
        },
        "status": {
          "enum": [
            "ok",
            "failed",
            "unavailable"
          ],
          "description": "ok: the scanner ran and its report was read; failed: it errored, timed out or wrote an unreadable report; unavailable: it is not installed."
        },
        "findings": {
          "type": "array",
          "maxItems": 5000,
          "items": {
            "$ref": "#/$defs/ScannerFinding"
          }
        },
        "artifacts": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "report"
          ],
          "properties": {
            "report": {
              "$ref": "#/$defs/ArtifactRef"
            }
          }
        },
        "executorSignature": {
          "type": "string",
          "pattern": "^[0-9a-f]{64}$"
        }
      }
    },
    "SecurityScanResult": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "headSha",
        "records"
      ],
      "properties": {
        "headSha": {
          "$ref": "#/$defs/GitSha"
        },
        "records": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ScannerRunRecord"
          }
        }
      }
    },
    "Embedding": {
      "type": "array",
      "description": "One vector of the deployment's embedding model; the dimension is fixed per deployment (U-02, IN-24)",
      "minItems": 1024,
      "maxItems": 1024,
      "items": {
        "type": "number"
      }
    },
    "MemoryScope": {
      "type": "string",
      "enum": [
        "organization",
        "project",
        "task"
      ]
    },
    "ContentSha256": {
      "type": "string",
      "pattern": "^[0-9a-f]{64}$"
    },
    "MemorySearchRequest": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "query",
        "queryEmbedding",
        "embeddingModel"
      ],
      "properties": {
        "query": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2000
        },
        "queryEmbedding": {
          "$ref": "#/$defs/Embedding"
        },
        "embeddingModel": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "kinds": {
          "type": "array",
          "maxItems": 20,
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 50
          }
        },
        "k": {
          "type": "integer",
          "minimum": 1,
          "maximum": 50
        }
      }
    },
    "MemoryHit": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "chunkId",
        "documentId",
        "scope",
        "kind",
        "title",
        "content",
        "score"
      ],
      "properties": {
        "chunkId": {
          "$ref": "#/$defs/Uuid"
        },
        "documentId": {
          "$ref": "#/$defs/Uuid"
        },
        "scope": {
          "$ref": "#/$defs/MemoryScope"
        },
        "kind": {
          "type": "string"
        },
        "title": {
          "type": "string"
        },
        "content": {
          "type": "string"
        },
        "score": {
          "type": "number"
        }
      }
    },
    "MemoryPinned": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "documentId",
        "scope",
        "kind",
        "title",
        "bodyMd"
      ],
      "properties": {
        "documentId": {
          "$ref": "#/$defs/Uuid"
        },
        "scope": {
          "$ref": "#/$defs/MemoryScope"
        },
        "kind": {
          "type": "string"
        },
        "title": {
          "type": "string"
        },
        "bodyMd": {
          "type": "string"
        }
      }
    },
    "MemorySearchResponse": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "hits",
        "pinned"
      ],
      "properties": {
        "hits": {
          "type": "array",
          "maxItems": 50,
          "items": {
            "$ref": "#/$defs/MemoryHit"
          }
        },
        "pinned": {
          "type": "array",
          "maxItems": 20,
          "items": {
            "$ref": "#/$defs/MemoryPinned"
          }
        }
      }
    },
    "MemoryChunk": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "ordinal",
        "content",
        "tokenCount",
        "embedding"
      ],
      "properties": {
        "ordinal": {
          "type": "integer",
          "minimum": 0
        },
        "content": {
          "type": "string",
          "minLength": 1,
          "maxLength": 20000
        },
        "tokenCount": {
          "type": "integer",
          "minimum": 1
        },
        "embedding": {
          "$ref": "#/$defs/Embedding"
        }
      }
    },
    "MemoryChunksUpsert": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "documentId",
        "contentSha256",
        "embeddingModel",
        "chunks"
      ],
      "properties": {
        "documentId": {
          "$ref": "#/$defs/Uuid"
        },
        "contentSha256": {
          "$ref": "#/$defs/ContentSha256"
        },
        "embeddingModel": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "chunks": {
          "type": "array",
          "minItems": 1,
          "maxItems": 500,
          "items": {
            "$ref": "#/$defs/MemoryChunk"
          }
        }
      }
    },
    "MemoryIndexJob": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "schemaVersion",
        "documentId",
        "contentSha256"
      ],
      "properties": {
        "schemaVersion": {
          "const": "1"
        },
        "documentId": {
          "$ref": "#/$defs/Uuid"
        },
        "contentSha256": {
          "$ref": "#/$defs/ContentSha256"
        },
        "traceparent": {
          "type": "string"
        }
      }
    },
    "MemoryDocumentBody": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "id",
        "kind",
        "title",
        "bodyMd",
        "contentSha256"
      ],
      "properties": {
        "id": {
          "$ref": "#/$defs/Uuid"
        },
        "kind": {
          "type": "string"
        },
        "title": {
          "type": "string"
        },
        "bodyMd": {
          "type": "string"
        },
        "contentSha256": {
          "$ref": "#/$defs/ContentSha256"
        }
      }
    },
    "ProjectPlan": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "summary",
        "epics",
        "milestones",
        "traceability",
        "openQuestions",
        "proposedScopeChanges",
        "risks"
      ],
      "properties": {
        "summary": {
          "type": "string"
        },
        "epics": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "ref",
              "title",
              "description",
              "priority",
              "stories"
            ],
            "properties": {
              "ref": {
                "type": "string"
              },
              "title": {
                "type": "string"
              },
              "description": {
                "type": "string"
              },
              "priority": {
                "enum": [
                  "P0",
                  "P1",
                  "P2",
                  "P3"
                ]
              },
              "stories": {
                "type": "array",
                "items": {
                  "type": "object",
                  "additionalProperties": false,
                  "required": [
                    "ref",
                    "title",
                    "userStory",
                    "priority",
                    "acceptanceCriteria",
                    "dependsOn"
                  ],
                  "properties": {
                    "ref": {
                      "type": "string"
                    },
                    "title": {
                      "type": "string"
                    },
                    "userStory": {
                      "type": "string"
                    },
                    "priority": {
                      "enum": [
                        "P0",
                        "P1",
                        "P2",
                        "P3"
                      ]
                    },
                    "acceptanceCriteria": {
                      "type": "array",
                      "items": {
                        "type": "object",
                        "additionalProperties": false,
                        "required": [
                          "ref",
                          "text"
                        ],
                        "properties": {
                          "ref": {
                            "type": "string"
                          },
                          "text": {
                            "type": "string"
                          }
                        }
                      }
                    },
                    "dependsOn": {
                      "type": "array",
                      "items": {
                        "type": "string"
                      }
                    }
                  }
                }
              }
            }
          }
        },
        "milestones": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "name",
              "storyRefs",
              "goal"
            ],
            "properties": {
              "name": {
                "type": "string"
              },
              "storyRefs": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              },
              "goal": {
                "type": "string"
              }
            }
          }
        },
        "traceability": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "requirementRef",
              "storyRefs"
            ],
            "properties": {
              "requirementRef": {
                "type": "string"
              },
              "storyRefs": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              }
            }
          }
        },
        "openQuestions": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "proposedScopeChanges": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "risks": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      }
    },
    "ArchitectureProposal": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "overview",
        "components",
        "apiContracts",
        "dataModels",
        "adrDrafts",
        "risks",
        "openQuestions"
      ],
      "properties": {
        "overview": {
          "type": "string"
        },
        "components": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "name",
              "responsibility",
              "interfaces"
            ],
            "properties": {
              "name": {
                "type": "string"
              },
              "responsibility": {
                "type": "string"
              },
              "interfaces": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              }
            }
          }
        },
        "apiContracts": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "name",
              "request",
              "response",
              "errors"
            ],
            "properties": {
              "name": {
                "type": "string"
              },
              "method": {
                "type": "string"
              },
              "path": {
                "type": "string"
              },
              "request": {
                "type": "string",
                "description": "request shape (JSON Schema or example, as text)"
              },
              "response": {
                "type": "string",
                "description": "response shape, as text"
              },
              "errors": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              }
            }
          }
        },
        "dataModels": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "name",
              "fields",
              "migrationsNeeded"
            ],
            "properties": {
              "name": {
                "type": "string"
              },
              "fields": {
                "type": "array",
                "items": {
                  "type": "object",
                  "additionalProperties": false,
                  "required": [
                    "name",
                    "type",
                    "description"
                  ],
                  "properties": {
                    "name": {
                      "type": "string"
                    },
                    "type": {
                      "type": "string"
                    },
                    "description": {
                      "type": "string"
                    }
                  }
                }
              },
              "migrationsNeeded": {
                "type": "boolean"
              }
            }
          }
        },
        "adrDrafts": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "title",
              "context",
              "decision",
              "alternatives",
              "consequences"
            ],
            "properties": {
              "title": {
                "type": "string"
              },
              "context": {
                "type": "string"
              },
              "decision": {
                "type": "string"
              },
              "alternatives": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              },
              "consequences": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              }
            }
          }
        },
        "risks": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "openQuestions": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      }
    },
    "TaskBreakdown": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "storyId",
        "tasks"
      ],
      "properties": {
        "storyId": {
          "type": "string",
          "description": "UUID"
        },
        "tasks": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "ref",
              "title",
              "type",
              "requiredRole",
              "objective",
              "acceptanceCriteria",
              "likelyPaths",
              "contractRefs",
              "testExpectations",
              "dependsOn",
              "estimatedSize"
            ],
            "properties": {
              "ref": {
                "type": "string"
              },
              "title": {
                "type": "string"
              },
              "type": {
                "enum": [
                  "feature",
                  "bugfix",
                  "infrastructure"
                ]
              },
              "requiredRole": {
                "enum": [
                  "backend",
                  "frontend",
                  "ai",
                  "devops"
                ]
              },
              "objective": {
                "type": "string"
              },
              "acceptanceCriteria": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              },
              "likelyPaths": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              },
              "contractRefs": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              },
              "testExpectations": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              },
              "dependsOn": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              },
              "estimatedSize": {
                "enum": [
                  "S",
                  "M",
                  "L"
                ]
              }
            }
          }
        }
      }
    },
    "ImplementationReport": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "taskId",
        "branch",
        "headSha",
        "objective",
        "summary",
        "filesChanged",
        "technicalDecisions",
        "testsExecuted",
        "acceptanceCriteria",
        "addressedFindings",
        "knownLimitations",
        "newDependencies"
      ],
      "properties": {
        "taskId": {
          "type": "string",
          "description": "UUID"
        },
        "branch": {
          "type": "string"
        },
        "headSha": {
          "type": "string",
          "description": "git commit SHA (40 hex)"
        },
        "objective": {
          "type": "string"
        },
        "summary": {
          "type": "string"
        },
        "filesChanged": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "path",
              "changeType",
              "purpose"
            ],
            "properties": {
              "path": {
                "type": "string"
              },
              "changeType": {
                "enum": [
                  "added",
                  "modified",
                  "deleted"
                ]
              },
              "purpose": {
                "type": "string"
              }
            }
          }
        },
        "technicalDecisions": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "decision",
              "rationale"
            ],
            "properties": {
              "decision": {
                "type": "string"
              },
              "rationale": {
                "type": "string"
              }
            }
          }
        },
        "testsExecuted": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "testRunId",
              "suite"
            ],
            "properties": {
              "testRunId": {
                "type": "string",
                "description": "UUID"
              },
              "suite": {
                "type": "string"
              }
            }
          }
        },
        "acceptanceCriteria": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "criterionId",
              "status",
              "evidence"
            ],
            "properties": {
              "criterionId": {
                "type": "string",
                "description": "UUID"
              },
              "status": {
                "enum": [
                  "met",
                  "partial",
                  "not_met"
                ]
              },
              "evidence": {
                "type": "string"
              }
            }
          }
        },
        "addressedFindings": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "findingId",
              "resolution",
              "note"
            ],
            "properties": {
              "findingId": {
                "type": "string",
                "description": "UUID"
              },
              "resolution": {
                "enum": [
                  "fixed",
                  "disputed"
                ]
              },
              "note": {
                "type": "string"
              }
            }
          }
        },
        "knownLimitations": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "newDependencies": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "name",
              "version",
              "licence",
              "reason"
            ],
            "properties": {
              "name": {
                "type": "string"
              },
              "version": {
                "type": "string"
              },
              "licence": {
                "type": "string"
              },
              "reason": {
                "type": "string"
              }
            }
          }
        }
      }
    },
    "Finding": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "severity",
        "category",
        "title",
        "rationale",
        "suggestion",
        "blocking"
      ],
      "properties": {
        "id": {
          "type": "string",
          "description": "UUID"
        },
        "severity": {
          "enum": [
            "CRITICAL",
            "HIGH",
            "MEDIUM",
            "LOW",
            "NIT"
          ]
        },
        "category": {
          "enum": [
            "correctness",
            "architecture",
            "security",
            "maintainability",
            "performance",
            "error_handling",
            "tests",
            "dependencies"
          ]
        },
        "file": {
          "type": "string"
        },
        "line": {
          "type": "integer"
        },
        "title": {
          "type": "string"
        },
        "rationale": {
          "type": "string"
        },
        "suggestion": {
          "type": "string"
        },
        "blocking": {
          "type": "boolean"
        }
      }
    },
    "ReviewReport": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "pullRequestId",
        "headSha",
        "outcome",
        "summary",
        "criteriaAssessment",
        "findings"
      ],
      "properties": {
        "pullRequestId": {
          "type": "string",
          "description": "UUID"
        },
        "headSha": {
          "type": "string",
          "description": "git commit SHA (40 hex)"
        },
        "outcome": {
          "enum": [
            "APPROVED",
            "APPROVED_WITH_COMMENTS",
            "CHANGES_REQUESTED",
            "REJECTED"
          ]
        },
        "summary": {
          "type": "string"
        },
        "criteriaAssessment": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "criterionId",
              "status",
              "evidence"
            ],
            "properties": {
              "criterionId": {
                "type": "string",
                "description": "UUID"
              },
              "status": {
                "enum": [
                  "met",
                  "partial",
                  "not_met"
                ]
              },
              "evidence": {
                "type": "string"
              }
            }
          }
        },
        "findings": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Finding"
          }
        }
      }
    },
    "BugReport": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "title",
        "severity",
        "headSha",
        "sandboxImage",
        "stepsToReproduce",
        "expected",
        "actual",
        "testRunId"
      ],
      "properties": {
        "title": {
          "type": "string"
        },
        "severity": {
          "enum": [
            "CRITICAL",
            "HIGH",
            "MEDIUM",
            "LOW"
          ]
        },
        "headSha": {
          "type": "string",
          "description": "git commit SHA (40 hex)"
        },
        "sandboxImage": {
          "type": "string"
        },
        "stepsToReproduce": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "expected": {
          "type": "string"
        },
        "actual": {
          "type": "string"
        },
        "logExcerptArtifactId": {
          "type": "string",
          "description": "UUID"
        },
        "suspectedArea": {
          "type": "string"
        },
        "testRunId": {
          "type": "string",
          "description": "UUID"
        }
      }
    },
    "QAReport": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "pullRequestId",
        "headSha",
        "verdict",
        "scenarios",
        "regressions",
        "flaky",
        "bugReports"
      ],
      "properties": {
        "pullRequestId": {
          "type": "string",
          "description": "UUID"
        },
        "headSha": {
          "type": "string",
          "description": "git commit SHA (40 hex)"
        },
        "verdict": {
          "enum": [
            "PASSED",
            "FAILED"
          ]
        },
        "scenarios": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "criterionId",
              "name",
              "steps",
              "expected",
              "actual",
              "status",
              "testRunId"
            ],
            "properties": {
              "criterionId": {
                "type": "string",
                "description": "UUID"
              },
              "name": {
                "type": "string"
              },
              "steps": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              },
              "expected": {
                "type": "string"
              },
              "actual": {
                "type": "string"
              },
              "status": {
                "enum": [
                  "pass",
                  "fail",
                  "blocked"
                ]
              },
              "testRunId": {
                "type": "string",
                "description": "UUID"
              }
            }
          }
        },
        "regressions": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "flaky": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "bugReports": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/BugReport"
          }
        }
      }
    },
    "SecurityReport": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "headSha",
        "verdict",
        "scannerRuns",
        "findings"
      ],
      "properties": {
        "pullRequestId": {
          "type": "string",
          "description": "UUID"
        },
        "headSha": {
          "type": "string",
          "description": "git commit SHA (40 hex)"
        },
        "verdict": {
          "enum": [
            "PASS",
            "PASS_WITH_FINDINGS",
            "BLOCK"
          ]
        },
        "scannerRuns": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "scanner",
              "version",
              "artifactId",
              "exitCode"
            ],
            "properties": {
              "scanner": {
                "type": "string"
              },
              "version": {
                "type": "string"
              },
              "artifactId": {
                "type": "string",
                "description": "UUID"
              },
              "exitCode": {
                "type": "integer"
              }
            }
          }
        },
        "findings": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "severity",
              "title",
              "exploitScenario",
              "remediation",
              "source"
            ],
            "properties": {
              "cwe": {
                "type": "string"
              },
              "severity": {
                "enum": [
                  "CRITICAL",
                  "HIGH",
                  "MEDIUM",
                  "LOW"
                ]
              },
              "file": {
                "type": "string"
              },
              "line": {
                "type": "integer"
              },
              "title": {
                "type": "string"
              },
              "exploitScenario": {
                "type": "string"
              },
              "remediation": {
                "type": "string"
              },
              "source": {
                "enum": [
                  "scanner",
                  "manual"
                ]
              },
              "falsePositive": {
                "type": "object",
                "additionalProperties": false,
                "required": [
                  "reason"
                ],
                "properties": {
                  "reason": {
                    "type": "string"
                  }
                }
              }
            }
          }
        }
      }
    },
    "ReleaseReadinessReport": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "version",
        "verdict",
        "included",
        "excluded",
        "releaseNotes",
        "deploymentPlan",
        "blockingReasons"
      ],
      "properties": {
        "version": {
          "type": "string"
        },
        "verdict": {
          "enum": [
            "READY",
            "NOT_READY"
          ]
        },
        "included": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "taskId",
              "prNumber",
              "mergedSha",
              "evidence"
            ],
            "properties": {
              "taskId": {
                "type": "string",
                "description": "UUID"
              },
              "prNumber": {
                "type": "integer"
              },
              "mergedSha": {
                "type": "string",
                "description": "git commit SHA (40 hex)"
              },
              "evidence": {
                "type": "array",
                "items": {
                  "type": "object",
                  "additionalProperties": false,
                  "required": [
                    "type",
                    "id"
                  ],
                  "properties": {
                    "type": {
                      "type": "string"
                    },
                    "id": {
                      "type": "string"
                    }
                  }
                }
              }
            }
          }
        },
        "excluded": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "taskId",
              "reason"
            ],
            "properties": {
              "taskId": {
                "type": "string",
                "description": "UUID"
              },
              "reason": {
                "type": "string"
              }
            }
          }
        },
        "releaseNotes": {
          "type": "string"
        },
        "deploymentPlan": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "steps",
            "migrations",
            "verification",
            "rollback"
          ],
          "properties": {
            "steps": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "migrations": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "verification": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "rollback": {
              "type": "array",
              "items": {
                "type": "string"
              }
            }
          }
        },
        "blockingReasons": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      }
    },
    "EchoOutput": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "echo",
        "steps"
      ],
      "description": "Echo test agent output",
      "properties": {
        "echo": {
          "type": "string"
        },
        "steps": {
          "type": "integer"
        }
      }
    },
    "BugReproductionReport": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "qaReportId",
        "results"
      ],
      "description": "M5b (IN-97): the scripted re-run of each bug report's failing suite; the platform judges reproduction from the signed test runs",
      "properties": {
        "qaReportId": {
          "type": "string",
          "description": "UUID"
        },
        "results": {
          "type": "array",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "bugId",
              "testRunId"
            ],
            "properties": {
              "bugId": {
                "type": "string",
                "description": "UUID"
              },
              "testRunId": {
                "type": "string",
                "description": "UUID"
              }
            }
          }
        }
      }
    },
    "AdrRevision": {
      "type": "object",
      "additionalProperties": false,
      "description": "IN-128: the TL's replacement for an approved ADR the PO asked to revise, and the text of the not-started tasks it changes.",
      "required": [
        "adr",
        "taskChanges"
      ],
      "properties": {
        "adr": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "title",
            "context",
            "decision",
            "alternatives",
            "consequences"
          ],
          "properties": {
            "title": {
              "type": "string"
            },
            "context": {
              "type": "string"
            },
            "decision": {
              "type": "string"
            },
            "alternatives": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "consequences": {
              "type": "array",
              "items": {
                "type": "string"
              }
            }
          }
        },
        "taskChanges": {
          "type": "array",
          "maxItems": 200,
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "taskId",
              "title",
              "objective",
              "acceptanceCriteria",
              "likelyPaths",
              "testExpectations",
              "reason"
            ],
            "properties": {
              "taskId": {
                "type": "string",
                "description": "UUID: one of the run input's tasks"
              },
              "title": {
                "type": "string",
                "minLength": 1
              },
              "objective": {
                "type": "string",
                "minLength": 1
              },
              "acceptanceCriteria": {
                "type": "array",
                "minItems": 1,
                "items": {
                  "type": "string",
                  "minLength": 1
                }
              },
              "likelyPaths": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              },
              "testExpectations": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              },
              "reason": {
                "type": "string",
                "minLength": 1,
                "description": "why the revised ADR changes this task"
              }
            }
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
            },
            "models": {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "primary"
              ],
              "description": "Provider model ids the aliases resolved to at run creation (U-01)",
              "properties": {
                "primary": {
                  "type": "string"
                },
                "fallback": {
                  "type": "string"
                }
              }
            },
            "effort": {
              "enum": [
                "low",
                "medium",
                "high"
              ]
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
        },
        "pricing": {
          "type": "object",
          "description": "Prices per model for the runtime's own limit checks (IN-19); the control plane recomputes authoritative cost",
          "additionalProperties": {
            "$ref": "#/$defs/ModelPrice"
          }
        },
        "spent": {
          "type": "object",
          "description": "What earlier attempts of this run already used, from the control plane's llm_calls; the runtime counts it against the run's limits so a retry never gets a fresh budget",
          "additionalProperties": false,
          "required": [
            "costUsd",
            "outputTokens"
          ],
          "properties": {
            "costUsd": {
              "type": "number",
              "minimum": 0
            },
            "outputTokens": {
              "type": "integer",
              "minimum": 0
            }
          }
        }
      }
    },
    "ModelPrice": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "inputPerMtok",
        "outputPerMtok",
        "cachedInputPerMtok"
      ],
      "properties": {
        "inputPerMtok": {
          "type": "number",
          "minimum": 0
        },
        "outputPerMtok": {
          "type": "number",
          "minimum": 0
        },
        "cachedInputPerMtok": {
          "type": "number",
          "minimum": 0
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
