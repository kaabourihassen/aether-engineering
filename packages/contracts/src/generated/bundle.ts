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
          "maxItems": 2000,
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
