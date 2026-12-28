import { z } from 'zod';
import { TASK_STATUSES } from '../database/schema.js';

/**
 * Response shapes of the public API as they travel (JSON): timestamps are ISO strings, numeric columns that
 * the API converts are numbers, Postgres numeric columns it does not convert stay strings (IN-39).
 * Objects are strict so a field that leaks into a response (a hash, a secret) fails the contract test.
 */
const ts = z.iso.datetime({ offset: true });
const json = z.record(z.string(), z.unknown());
const id = z.uuid();
export const Items = <T extends z.ZodType>(item: T) => z.strictObject({ items: z.array(item) });

export const TaskStatus = z.enum(TASK_STATUSES);
export const ApprovalStatus = z.enum(['pending', 'approved', 'rejected', 'expired', 'superseded']);
export const ApprovalKind = z.enum([
  'requirements', 'plan', 'architecture', 'scope_change', 'sensitive_operation', 'merge', 'release', 'deployment', 'resume_escalated',
]);
export const RunStatus = z.enum(['QUEUED', 'CLAIMED', 'RUNNING', 'PAUSED', 'SUCCEEDED', 'FAILED', 'NEEDS_HUMAN', 'BLOCKED', 'CANCELLED', 'LOST']);

export const SessionUser = z.strictObject({
  id, email: z.string(), displayName: z.string(), role: z.enum(['owner', 'maintainer', 'viewer']), mfaEnabled: z.boolean(),
});
export const LoginResponse = z.strictObject({ user: SessionUser, csrfToken: z.string() });
export const MeResponse = z.strictObject({ user: SessionUser, csrfToken: z.string(), mfaVerified: z.boolean() });
export const TotpEnrollResponse = z.strictObject({ secret: z.string(), otpauthUri: z.string() });

export const HealthResponse = z.strictObject({
  status: z.enum(['ok', 'degraded', 'down']),
  checks: z.strictObject({
    database: z.enum(['up', 'down']), redis: z.enum(['up', 'down']),
    workers: z.strictObject({ agent_runtime: z.number().int(), executor: z.number().int() }),
  }),
});

export const ProjectResponse = z.strictObject({
  id, key: z.string(), name: z.string(), description: z.string().nullable(), status: z.enum(['active', 'paused', 'archived']),
  taskSeq: z.number().int(), budgetUsdMonthly: z.string().nullable(), budgetUsdPerTask: z.string().nullable(), settings: json,
  createdBy: id, createdAt: ts, updatedAt: ts, version: z.number().int(),
});
export const RepositoryResponse = z.strictObject({
  id, projectId: id, installationId: id.nullable(), githubRepoId: z.number().nullable(), fullName: z.string(), defaultBranch: z.string(),
  enabled: z.boolean(), protectedBranches: z.array(z.string()), branchProtectionVerifiedAt: ts.nullable(), executionProfile: json,
  sensitivePaths: z.array(z.string()), cloneUrl: z.string().nullable(), createdAt: ts, updatedAt: ts, version: z.number().int(),
  // M4a (IN-74, IN-75)
  source: z.enum(['local', 'github']),
  protection: z.strictObject({ protected: z.boolean(), findings: z.array(z.string()), checkedAt: ts }).nullable(),
  protectionOverrideApprovalId: id.nullable(),
});
export const GithubInstallationResponse = z.strictObject({
  id, installationId: z.number().int(), accountLogin: z.string(), accountType: z.string(), permissions: z.record(z.string(), z.string()),
  events: z.array(z.string()), repositorySelection: z.string().nullable(), suspendedAt: ts.nullable(), deletedAt: ts.nullable(),
  createdAt: ts, updatedAt: ts,
});
export const GithubRepositoryResponse = z.strictObject({
  githubRepoId: z.number().int(), fullName: z.string(), defaultBranch: z.string(), private: z.boolean(),
});
export const PullRequestResponse = z.strictObject({
  id, taskId: id, repositoryId: id, number: z.number().int(), url: z.string(), title: z.string(), headBranch: z.string(), baseBranch: z.string(),
  headSha: z.string(), baseSha: z.string(), state: z.enum(['open', 'closed', 'merged']), draft: z.boolean(), authorAgentId: id,
  mergedSha: z.string().nullable(), mergedByLogin: z.string().nullable(), mergedAt: ts.nullable(), lastSyncedAt: ts, createdAt: ts, updatedAt: ts,
});
export const PullRequestDiffResponse = z.strictObject({ diff: z.string(), truncated: z.boolean() });
export const RequirementDocumentResponse = z.strictObject({
  id, projectId: id, revision: z.number().int(), title: z.string(), bodyMd: z.string(),
  status: z.enum(['draft', 'submitted', 'approved', 'superseded']), approvalId: id.nullable(), requirementRefs: z.array(z.string()),
  createdBy: id, createdAt: ts,
});
export const SubmitResponse = RequirementDocumentResponse.extend({ runId: id });
export const ReviseResponse = z.strictObject({ runId: id });
export const ResumeResponse = z.strictObject({ planId: id, step: z.enum(['architecture', 'breakdown']), runId: id });

export const TaskResponse = z.strictObject({
  id, projectId: id, key: z.string(), kind: z.enum(['epic', 'story', 'task']), type: z.enum(['feature', 'bugfix', 'infrastructure']).nullable(),
  parentId: id.nullable(), title: z.string(), description: z.string(), priority: z.enum(['P0', 'P1', 'P2', 'P3']),
  requiredRole: z.enum(['backend', 'frontend', 'ai', 'devops']).nullable(), repositoryId: id.nullable(), status: TaskStatus,
  statusBeforeBlock: TaskStatus.nullable(), blockedReason: z.string().nullable(), reviewCycles: z.number().int(), qaCycles: z.number().int(), commentRounds: z.number().int(),
  spec: json, planApprovalId: id.nullable(), createdByActor: json, createdAt: ts, updatedAt: ts, version: z.number().int(),
});
export const CriterionResponse = z.strictObject({ id, taskId: id, ref: z.string(), text: z.string(), position: z.number().int() });
export const WorkspaceSummaryResponse = z.strictObject({
  id, status: z.enum(['PROVISIONING', 'READY', 'IN_USE', 'SUSPENDED', 'TEARING_DOWN', 'DELETED', 'ERROR']), branch: z.string(),
  baseSha: z.string().nullable(), error: z.string().nullable(),
});
export const TaskDetailResponse = z.strictObject({
  task: TaskResponse, criteria: z.array(CriterionResponse), dependsOn: z.array(TaskResponse), dependents: z.array(TaskResponse),
  workspace: WorkspaceSummaryResponse.nullable(),
});
export const TransitionResponse = z.strictObject({
  id, taskId: id, fromStatus: TaskStatus, toStatus: TaskStatus, actor: json, reason: z.string().nullable(),
  evidence: z.array(z.strictObject({ type: z.string(), id: z.string() })), runId: id.nullable(), taskVersion: z.number().int(), occurredAt: ts,
});

export const ApprovalResponse = z.strictObject({
  id, projectId: id, kind: ApprovalKind, subjectType: z.string(), subjectId: id, boundSha: z.string().nullable(), summary: z.string(),
  details: json, evidence: z.array(z.unknown()), requestedBy: json, status: ApprovalStatus, decidedBy: id.nullable(), decidedAt: ts.nullable(),
  decisionNote: z.string().nullable(), mfaVerified: z.boolean(), expiresAt: ts.nullable(), createdAt: ts,
});

export const RunResponse = z.strictObject({
  id, rootRunId: id, parentRunId: id.nullable(), projectId: id.nullable(), taskId: id.nullable(), agentKey: z.string(), agentVersion: z.string(),
  agentVersionId: id.nullable(), promptSha256: z.string(), outputSchema: z.string(), modelPolicy: json, purpose: z.string(),
  attempt: z.number().int(), maxAttempts: z.number().int(), resumeFromCheckpoint: z.boolean(), status: RunStatus,
  directive: z.enum(['continue', 'pause', 'cancel']), input: json, output: json.nullable(), error: json.nullable(),
  handoffs: z.array(z.unknown()), escalations: z.array(z.unknown()),
  limits: z.strictObject({ maxSteps: z.number(), maxCostUsd: z.number(), wallClockSec: z.number(), maxOutputTokens: z.number() }),
  allowedTools: z.array(z.string()), workerId: z.string().nullable(), leaseExpiresAt: ts.nullable(), heartbeatCount: z.number().int(),
  lastStep: z.number().int(), infraFailures: z.number().int(), inputTokens: z.number(), outputTokens: z.number(), cachedTokens: z.number(),
  costUsd: z.number(), llmCalls: z.number().int(), toolCalls: z.number().int(), durationMs: z.number(), traceparent: z.string().nullable(),
  createdBy: json, queuedAt: ts, claimedAt: ts.nullable(), startedAt: ts.nullable(), finishedAt: ts.nullable(), updatedAt: ts, version: z.number().int(),
});
/** M6c: doc 09 `/runs/{id}/tool-calls/{toolCallId}`. */
export const ToolCallResponse = z.strictObject({
  toolCallId: id, tool: z.string(), step: z.number().int(), startedAt: ts, inputDigest: z.string(),
  finishedAt: ts.nullable(), ok: z.boolean().nullable(), errorCode: z.string().nullable(), durationMs: z.number().int().nullable(), outputPreview: z.string().nullable(),
});
/** M6c: doc 09 `/artifacts/{id}` (metadata; never the storage path). */
export const ArtifactResponse = z.strictObject({
  id, projectId: id.nullable(), runId: id.nullable(), kind: z.string(), mediaType: z.string(), sizeBytes: z.number().int(), sha256: z.string(),
  redacted: z.boolean(), createdAt: ts,
});
/** M6c: doc 09 `/dead-letters` (never the job payload). */
export const DeadLetterResponse = z.strictObject({
  id, queue: z.string(), jobId: z.string(), error: z.string(), attempts: z.number().int(), createdAt: ts, resolvedAt: ts.nullable(), resolution: z.string().nullable(),
});
export const DeadLetterItemResponse = DeadLetterResponse.extend({
  run: z.strictObject({ id, agentKey: z.string(), projectId: id.nullable(), taskId: id.nullable(), status: z.string() }).nullable(),
});
/** M6c: doc 09 `/settings`: effective configuration; secrets only as presence booleans. */
export const SettingsResponse = z.strictObject({
  modelAliases: z.record(z.string(), z.strictObject({ provider: z.string(), model: z.string() })),
  runLimits: z.strictObject({
    leaseSeconds: z.number().int(), heartbeatIntervalSeconds: z.number().int(), maxAttempts: z.number().int(), maxInfraFailures: z.number().int(), planMaxAttempts: z.number().int(),
  }),
  securityScanners: z.array(z.string()),
  embeddingModel: z.string(),
  github: z.strictObject({ configured: z.boolean(), appSlug: z.string().nullable() }),
  secrets: z.strictObject({ githubAppPrivateKey: z.boolean(), githubWebhookSecret: z.boolean(), evidenceSigningKey: z.boolean(), tokenSigningKey: z.boolean() }),
  modelPricesPath: z.string(),
});
export const RunEventResponse = z.strictObject({
  runId: id, id, step: z.number().int(), type: z.string(), payload: json, occurredAt: ts, receivedAt: ts, seq: z.number().int(),
});

export const AgentSummaryResponse = z.strictObject({
  key: z.string(), displayName: z.string(), roleClass: z.string(), enabled: z.boolean(), activeVersion: z.string(), promptSha256: z.string(),
  outputSchema: z.string(), modelPolicy: json, runs7d: z.number().int(), successRate7d: z.number().nullable(),
});
export const AgentDetailResponse = z.strictObject({
  key: z.string(), displayName: z.string(), roleClass: z.string(), enabled: z.boolean(), activeVersion: z.string(), promptSha256: z.string(),
  definition: json, prompt: z.string(),
  versions: z.array(z.strictObject({ version: z.string(), publishedAt: ts, active: z.boolean() })),
  evals: z.array(z.strictObject({
    id, suite: z.string(), version: z.string(), promptSha256: z.string(), provider: z.string(), passed: z.boolean(), summary: json, ranAt: ts,
  })),
});
export const ModelPriceResponse = z.strictObject({
  provider: z.string(), model: z.string(), effectiveFrom: z.string(), inputPerMtok: z.number(), outputPerMtok: z.number(),
  cachedInputPerMtok: z.number(), cachedInputPerMtokSet: z.boolean(),
});
export const AuditEventResponse = z.strictObject({
  seq: z.number().int(), id, occurredAt: ts, actor: json, action: z.string(), projectId: id.nullable(), subjectType: z.string().nullable(),
  subjectId: z.string().nullable(), data: json, traceId: z.string().nullable(), prevHash: z.string(), hash: z.string(),
});
export const AuditListResponse = z.strictObject({ items: z.array(AuditEventResponse), nextCursor: z.strictObject({ beforeSeq: z.number().int() }).nullable() });
export const AuditVerifyResponse = z.strictObject({ ok: z.boolean(), checked: z.number().int(), firstBrokenSeq: z.number().int().optional() });

// ---- Read models for the dashboard (IN-43) ----
// M6a (IN-115): the org overview, spend and agent metrics.
export const OverviewResponse = z.strictObject({
  activeTasksByStatus: z.record(z.string(), z.number().int()),
  blockedTasks: z.strictObject({
    count: z.number().int(),
    items: z.array(z.strictObject({ id, key: z.string(), title: z.string(), projectId: id, blockedReason: z.string().nullable() })),
  }),
  runningAgents: z.array(z.strictObject({ agentKey: z.string(), runs: z.number().int() })),
  pendingApprovals: z.number().int(), spendMonthToDateUsd: z.number(), projects: z.number().int(),
});
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Usage = { costUsd: z.number(), llmCalls: z.number().int(), inputTokens: z.number().int(), outputTokens: z.number().int() };
export const CostMetricsResponse = z.strictObject({
  from: day, to: day, groupBy: z.enum(['day', 'project', 'agent', 'model']), totalUsd: z.number(), llmCalls: z.number().int(),
  inputTokens: z.number().int(), outputTokens: z.number().int(),
  groups: z.array(z.strictObject({ key: z.string().nullable(), label: z.string(), ...Usage })),
});
const rate = z.number().nullable();
export const QualityMetricsResponse = z.strictObject({
  from: day, to: day,
  tasks: z.strictObject({ finished: z.number().int(), done: z.number().int(), completionRate: rate }),
  codeReviews: z.strictObject({ total: z.number().int(), rejected: z.number().int(), rejectionRate: rate }),
  securityReviews: z.strictObject({ total: z.number().int(), blocked: z.number().int(), blockRate: rate }),
  qa: z.strictObject({ total: z.number().int(), failed: z.number().int(), failureRate: rate }),
  runs: z.strictObject({ finished: z.number().int(), avgDurationMs: z.number().nullable() }),
  tokens: z.strictObject({ input: z.number().int(), output: z.number().int() }),
  blockedTasks: z.number().int(),
});
export const AgentMetricsResponse = z.strictObject({
  from: day, to: day,
  items: z.array(z.strictObject({
    agentKey: z.string(), runs: z.number().int(), succeeded: z.number().int(), failed: z.number().int(), successRate: z.number().nullable(),
    avgDurationMs: z.number().nullable(), costUsd: z.number(),
  })),
});
// M6b (IN-117): the task timeline and agent communication history.
export const TimelineItemResponse = z.strictObject({
  id: z.string(), at: ts,
  kind: z.enum(['transition', 'run', 'handoff', 'escalation', 'pull_request', 'commit', 'review', 'qa_report', 'approval_requested', 'approval_decided']),
  actor: json.nullable(), summary: z.string(), details: json,
});
export const TimelineResponse = Items(TimelineItemResponse);
export const CommunicationItemResponse = z.strictObject({
  id: z.string(), at: ts, kind: z.enum(['handoff', 'escalation']), runId: id, agentKey: z.string(), taskId: id.nullable(), taskKey: z.string().nullable(),
  details: json,
});
export const CommunicationsResponse = Items(CommunicationItemResponse);
export const DerivedStatus = z.enum(['PLANNED', 'IN_PROGRESS', 'DONE']);
export const BoardItemResponse = TaskResponse.extend({ derivedStatus: DerivedStatus.nullable() });

export const PlanSummaryResponse = z.strictObject({
  id, requirementDocumentId: id, status: z.enum(['pending', 'approved', 'rejected', 'superseded']), approvalId: id.nullable(), createdAt: ts,
  epics: z.number().int(), stories: z.number().int(), storiesBrokenDown: z.number().int(),
  architecture: z.enum(['none', 'running', 'awaiting_adrs', 'accepted', 'failed']), tlRunning: z.boolean(), pendingAdrs: z.number().int(),
  lastFailure: z.strictObject({ action: z.enum(['architecture.failed', 'breakdown.failed']), at: ts, storyId: id.optional() }).nullable(),
  canResume: z.boolean(),
});

/** The plan is a ProjectPlan@1 document (packages/contracts); the dashboard types it with @aether/contracts. */
export const SecurityFindingResponse = z.strictObject({
  id, reviewId: id.nullable(), repositoryId: id, headSha: z.string(), source: z.enum(['scanner', 'manual']), scanner: z.string().nullable(),
  cwe: z.string().nullable(), severity: z.enum(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']), file: z.string().nullable(), line: z.number().int().nullable(),
  title: z.string(), details: json, status: z.enum(['open', 'fixed', 'false_positive', 'accepted_risk']), createdAt: ts,
});

// M6b (IN-117): pull requests with their evidence chain, reviews with findings.
const TaskRef = z.strictObject({ id, key: z.string(), title: z.string(), status: TaskStatus });
const ReviewOutcome = z.enum(['APPROVED', 'APPROVED_WITH_COMMENTS', 'CHANGES_REQUESTED', 'REJECTED', 'PASS', 'PASS_WITH_FINDINGS', 'BLOCK']);
export const PullRequestListResponse = Items(PullRequestResponse.extend({
  task: TaskRef,
  status: z.strictObject({ review: ReviewOutcome.nullable(), security: z.union([ReviewOutcome, z.literal('not_required')]).nullable(), qa: z.enum(['PASSED', 'FAILED']).nullable() }),
}));
const EvidenceReview = z.strictObject({ id, outcome: ReviewOutcome, summary: z.string(), createdAt: ts, blockingFindings: z.number().int() });
export const PullRequestDetailResponse = PullRequestResponse.extend({
  task: TaskRef, securityRequired: z.boolean(), securityReasons: z.array(z.string()),
  evidence: z.strictObject({
    headSha: z.string(),
    review: EvidenceReview.nullable(),
    security: EvidenceReview.extend({ openBlockingFindings: z.number().int() }).nullable(),
    qa: z.strictObject({ id, verdict: z.enum(['PASSED', 'FAILED']), allCriteriaVerified: z.boolean(), createdAt: ts }).nullable(),
    testRuns: z.array(z.strictObject({
      id, suite: z.string(), exitCode: z.number().int().nullable(), passed: z.number().int().nullable(), failed: z.number().int().nullable(), startedAt: ts,
    })),
    checks: z.array(z.strictObject({ appSlug: z.string(), status: z.string(), conclusion: z.string().nullable() })),
    approval: z.strictObject({ id, status: ApprovalStatus, decidedAt: ts.nullable(), mfaVerified: z.boolean() }).nullable(),
    missing: z.array(z.enum(['review', 'security', 'qa', 'tests', 'ci', 'approval'])),
  }),
});
export const ReviewFindingResponse = z.strictObject({
  id, severity: z.string(), category: z.string(), file: z.string().nullable(), line: z.number().int().nullable(), title: z.string(),
  rationale: z.string(), suggestion: z.string().nullable(), blocking: z.boolean(), status: z.string(), resolvedInSha: z.string().nullable(),
  resolutionNote: z.string().nullable(),
});
export const ReviewListResponse = Items(z.strictObject({
  id, pullRequestId: id, runId: id, kind: z.enum(['code', 'security']), headSha: z.string(), outcome: ReviewOutcome, summary: z.string(),
  report: json, stale: z.boolean(), createdAt: ts, findings: z.array(ReviewFindingResponse), securityFindings: z.array(SecurityFindingResponse),
}));
const QaReportSummary = z.strictObject({
  id, taskId: id, pullRequestId: id, runId: id, headSha: z.string(), verdict: z.enum(['PASSED', 'FAILED']), allCriteriaVerified: z.boolean(),
  stale: z.boolean(), createdAt: ts, bugs: z.number().int(),
});
export const QaReportListResponse = Items(QaReportSummary);
export const QaReportDetailResponse = QaReportSummary.extend({
  report: json,
  bugReports: z.array(z.strictObject({
    id, title: z.string(), severity: z.string(), body: json, testRunId: id.nullable(), status: z.string(), reproduced: z.boolean().nullable(),
    reproductionTestRunId: id.nullable(), createdAt: ts,
  })),
});
export const TestRunDetailResponse = z.strictObject({
  id, workspaceId: id, runId: id, taskId: id.nullable(), headSha: z.string(), suite: z.string(), argv: z.array(z.string()), sandboxImage: z.string(),
  exitCode: z.number().int().nullable(), passed: z.number().int().nullable(), failed: z.number().int().nullable(), skipped: z.number().int().nullable(),
  durationMs: z.number().int(), startedAt: ts, timedOut: z.boolean(), dirty: z.boolean(), scriptsChanged: z.boolean(), freshInstall: z.boolean(), createdAt: ts,
  artifacts: z.array(z.strictObject({
    id, role: z.enum(['stdout', 'stderr', 'junit']), kind: z.string(), mediaType: z.string(), sizeBytes: z.number().int(), sha256: z.string(), redacted: z.boolean(),
  })),
});
export const ProjectSecurityFindingsResponse = Items(SecurityFindingResponse.extend({ repositoryFullName: z.string() }));

export const ApprovalSubject = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('project_plan'), plan: json, status: z.string() }),
  z.strictObject({ type: z.literal('memory_document'), kind: z.string(), title: z.string(), status: z.string(), bodyMd: z.string() }),
]);
export const ApprovalDetailResponse = ApprovalResponse.extend({ subject: ApprovalSubject.nullable() });

export const LlmCallResponse = z.strictObject({
  model: z.string(), inputTokens: z.number().int(), outputTokens: z.number().int(), cachedTokens: z.number().int(), costUsd: z.number(),
  latencyMs: z.number().int(), stopReason: z.string().nullable(), occurredAt: ts,
});
export const RunDetailResponse = RunResponse.extend({
  promptVersion: z.strictObject({ agentVersion: z.string(), promptSha256: z.string() }),
  /** One row per LLM call; `llmCalls` (inherited) stays the count. */
  llmCallDetails: z.array(LlmCallResponse),
});
