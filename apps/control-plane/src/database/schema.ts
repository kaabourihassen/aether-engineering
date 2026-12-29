/**
 * Drizzle table definitions. MUST mirror migrations/*.sql (SQL is authoritative; this is the typed view).
 * test/integration/schema-sync.test.ts checks the columns against the live migrated database.
 */
import { sql } from 'drizzle-orm';
import type { RunModelPolicy } from '../agents/model-policy.js';
import {
  bigint,
  bigserial,
  boolean,
  customType,
  date,
  inet,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgSchema,
  pgTable,
  primaryKey,
  unique,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer<ArrayBufferLike> }>({ dataType: () => 'bytea' });
/** pgvector `vector(n)`; values cross the driver as the text form `[1,0,…]`. */
const vector = (name: string, dimensions: number) =>
  customType<{ data: number[]; driverData: string }>({
    dataType: () => `vector(${dimensions})`,
    toDriver: (v) => `[${v.join(',')}]`,
    fromDriver: (v) => JSON.parse(v) as number[],
  })(name);

const tz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const users = pgTable('users', {
  id: uuid('id').primaryKey(),
  email: text('email').notNull(),
  displayName: text('display_name').notNull(),
  role: text('role').$type<'owner' | 'maintainer' | 'viewer'>().notNull(),
  passwordHash: text('password_hash').notNull(),
  totpSecretEnc: bytea('totp_secret_enc'),
  totpEnabledAt: tz('totp_enabled_at'),
  disabledAt: tz('disabled_at'),
  createdAt: tz('created_at').notNull().defaultNow(),
  updatedAt: tz('updated_at').notNull().defaultNow(),
});

export const userSessions = pgTable('user_sessions', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  tokenHash: bytea('token_hash').notNull(),
  csrfToken: text('csrf_token').notNull(),
  ip: inet('ip'),
  userAgent: text('user_agent'),
  mfaVerifiedAt: tz('mfa_verified_at'),
  lastSeenAt: tz('last_seen_at').notNull().defaultNow(),
  expiresAt: tz('expires_at').notNull(),
  revokedAt: tz('revoked_at'),
  createdAt: tz('created_at').notNull().defaultNow(),
});

export type RunStatus =
  | 'QUEUED'
  | 'CLAIMED'
  | 'RUNNING'
  | 'PAUSED'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'NEEDS_HUMAN'
  | 'BLOCKED'
  | 'CANCELLED'
  | 'LOST';
export type RunDirective = 'continue' | 'pause' | 'cancel';

export const agentRuns = pgTable('agent_runs', {
  id: uuid('id').primaryKey(),
  rootRunId: uuid('root_run_id').notNull(),
  parentRunId: uuid('parent_run_id'),
  projectId: uuid('project_id'),
  taskId: uuid('task_id'),
  agentKey: text('agent_key').notNull(),
  agentVersion: text('agent_version').notNull(),
  agentVersionId: uuid('agent_version_id'),
  promptSha256: text('prompt_sha256').notNull(),
  outputSchema: text('output_schema').notNull(),
  modelPolicy: jsonb('model_policy').$type<RunModelPolicy>().notNull(),
  purpose: text('purpose').notNull(),
  attempt: integer('attempt').notNull().default(1),
  maxAttempts: integer('max_attempts').notNull(),
  resumeFromCheckpoint: boolean('resume_from_checkpoint').notNull().default(false),
  status: text('status').$type<RunStatus>().notNull(),
  directive: text('directive').$type<RunDirective>().notNull().default('continue'),
  input: jsonb('input').$type<Record<string, unknown>>().notNull(),
  output: jsonb('output').$type<Record<string, unknown>>(),
  error: jsonb('error').$type<Record<string, unknown>>(),
  handoffs: jsonb('handoffs').$type<unknown[]>().notNull().default([]),
  escalations: jsonb('escalations').$type<unknown[]>().notNull().default([]),
  limits: jsonb('limits').$type<{ maxSteps: number; maxCostUsd: number; wallClockSec: number; maxOutputTokens: number }>().notNull(),
  allowedTools: text('allowed_tools').array().notNull().default([]),
  workerId: text('worker_id'),
  leaseExpiresAt: tz('lease_expires_at'),
  heartbeatCount: integer('heartbeat_count').notNull().default(0),
  lastStep: integer('last_step').notNull().default(0),
  infraFailures: integer('infra_failures').notNull().default(0),
  inputTokens: bigint('input_tokens', { mode: 'number' }).notNull().default(0),
  outputTokens: bigint('output_tokens', { mode: 'number' }).notNull().default(0),
  cachedTokens: bigint('cached_tokens', { mode: 'number' }).notNull().default(0),
  costUsd: numeric('cost_usd', { precision: 12, scale: 4 }).notNull().default('0'),
  llmCalls: integer('llm_calls').notNull().default(0),
  toolCalls: integer('tool_calls').notNull().default(0),
  durationMs: bigint('duration_ms', { mode: 'number' }).notNull().default(0),
  traceparent: text('traceparent'),
  idempotencyKey: text('idempotency_key').notNull(),
  requestHash: text('request_hash'),
  createdBy: jsonb('created_by').$type<Record<string, unknown>>().notNull(),
  queuedAt: tz('queued_at').notNull().defaultNow(),
  claimedAt: tz('claimed_at'),
  startedAt: tz('started_at'),
  finishedAt: tz('finished_at'),
  updatedAt: tz('updated_at').notNull().defaultNow(),
  version: integer('version').notNull().default(0),
});
export type AgentRunRow = typeof agentRuns.$inferSelect;

export const runEvents = pgTable(
  'run_events',
  {
    runId: uuid('run_id').notNull(),
    id: uuid('id').notNull(),
    step: integer('step').notNull(),
    type: text('type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    occurredAt: tz('occurred_at').notNull(),
    receivedAt: tz('received_at').notNull().defaultNow(),
    /** Insert order; the live stream's cursor (IN-40). */
    seq: bigserial('seq', { mode: 'number' }).notNull(),
  },
  // Partitioned by month on occurred_at (IN-121), so the key holds it.
  (t) => [primaryKey({ columns: [t.runId, t.id, t.occurredAt] })],
);

export const outboxEvents = pgTable('outbox_events', {
  id: uuid('id').primaryKey(),
  type: text('type').notNull(),
  destination: text('destination').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  availableAt: tz('available_at').notNull().defaultNow(),
  dispatchedAt: tz('dispatched_at'),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  createdAt: tz('created_at').notNull().defaultNow(),
});

export const deadLetters = pgTable('dead_letters', {
  id: uuid('id').primaryKey(),
  queue: text('queue').notNull(),
  jobId: text('job_id').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  error: text('error').notNull(),
  attempts: integer('attempts').notNull(),
  resolvedAt: tz('resolved_at'),
  resolution: text('resolution'),
  createdAt: tz('created_at').notNull().defaultNow(),
});

export const workerHeartbeats = pgTable('worker_heartbeats', {
  workerId: text('worker_id').primaryKey(),
  kind: text('kind').$type<'agent_runtime' | 'executor'>().notNull(),
  version: text('version').notNull(),
  capacity: integer('capacity').notNull(),
  inFlight: integer('in_flight').notNull(),
  meta: jsonb('meta').$type<Record<string, unknown>>(),
  lastSeenAt: tz('last_seen_at').notNull(),
});

// ───────────── M2a: projects, approvals, requirements, repositories, tasks ─────────────

export const TASK_STATUSES = [
  'CREATED', 'PLANNING', 'READY', 'ASSIGNED', 'IN_PROGRESS', 'IMPLEMENTATION_COMPLETE', 'PR_OPEN',
  'IN_REVIEW', 'REVIEW_APPROVED', 'QA_IN_PROGRESS', 'QA_PASSED', 'AWAITING_HUMAN_APPROVAL', 'MERGED', 'DONE',
  'BLOCKED', 'CHANGES_REQUESTED', 'QA_FAILED', 'REJECTED', 'CANCELLED', 'FAILED',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const taskStatusEnum = pgEnum('task_status', TASK_STATUSES);

export type TaskKind = 'epic' | 'story' | 'task';
export type RequiredRole = 'backend' | 'frontend' | 'ai' | 'devops';
export type ApprovalKind =
  | 'requirements' | 'plan' | 'architecture' | 'scope_change' | 'sensitive_operation'
  | 'merge' | 'release' | 'deployment' | 'resume_escalated';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'superseded';

export const projects = pgTable('projects', {
  id: uuid('id').primaryKey(),
  key: text('key').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  status: text('status').$type<'active' | 'paused' | 'archived'>().notNull().default('active'),
  taskSeq: integer('task_seq').notNull().default(0),
  budgetUsdMonthly: numeric('budget_usd_monthly', { precision: 12, scale: 2 }),
  budgetUsdPerTask: numeric('budget_usd_per_task', { precision: 12, scale: 2 }),
  settings: jsonb('settings').$type<Record<string, unknown>>().notNull().default({}),
  createdBy: uuid('created_by').notNull(),
  createdAt: tz('created_at').notNull().defaultNow(),
  updatedAt: tz('updated_at').notNull().defaultNow(),
  version: integer('version').notNull().default(0),
});
export type ProjectRow = typeof projects.$inferSelect;

export const approvals = pgTable('approvals', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull(),
  kind: text('kind').$type<ApprovalKind>().notNull(),
  subjectType: text('subject_type').notNull(),
  subjectId: uuid('subject_id').notNull(),
  boundSha: text('bound_sha'),
  summary: text('summary').notNull(),
  details: jsonb('details').$type<Record<string, unknown>>().notNull(),
  evidence: jsonb('evidence').$type<unknown[]>().notNull().default([]),
  requestedBy: jsonb('requested_by').$type<Record<string, unknown>>().notNull(),
  status: text('status').$type<ApprovalStatus>().notNull().default('pending'),
  decidedBy: uuid('decided_by'),
  decidedAt: tz('decided_at'),
  decisionNote: text('decision_note'),
  mfaVerified: boolean('mfa_verified').notNull().default(false),
  expiresAt: tz('expires_at'),
  createdAt: tz('created_at').notNull().defaultNow(),
});
export type ApprovalRow = typeof approvals.$inferSelect;

export const requirementDocuments = pgTable('requirement_documents', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull(),
  revision: integer('revision').notNull(),
  title: text('title').notNull(),
  bodyMd: text('body_md').notNull(),
  status: text('status').$type<'draft' | 'submitted' | 'approved' | 'superseded'>().notNull(),
  approvalId: uuid('approval_id'),
  requirementRefs: text('requirement_refs').array().notNull().default(sql`'{}'`),
  createdBy: uuid('created_by').notNull(),
  createdAt: tz('created_at').notNull().defaultNow(),
});
export type RequirementDocumentRow = typeof requirementDocuments.$inferSelect;

export type ProjectPlanStatus = 'pending' | 'approved' | 'rejected' | 'superseded';
export const projectPlans = pgTable('project_plans', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull(),
  requirementDocumentId: uuid('requirement_document_id').notNull(),
  runId: uuid('run_id').notNull(),
  attempt: integer('attempt').notNull(),
  plan: jsonb('plan').notNull(),
  status: text('status').$type<ProjectPlanStatus>().notNull().default('pending'),
  approvalId: uuid('approval_id'),
  taskMap: jsonb('task_map').$type<Record<string, string>>().notNull().default({}),
  createdAt: tz('created_at').notNull().defaultNow(),
});
export type ProjectPlanRow = typeof projectPlans.$inferSelect;

export const repositories = pgTable('repositories', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull(),
  installationId: uuid('installation_id'),
  githubRepoId: bigint('github_repo_id', { mode: 'number' }),
  fullName: text('full_name').notNull(),
  defaultBranch: text('default_branch').notNull(),
  enabled: boolean('enabled').notNull().default(false),
  protectedBranches: text('protected_branches').array().notNull().default([]),
  branchProtectionVerifiedAt: tz('branch_protection_verified_at'),
  executionProfile: jsonb('execution_profile').$type<Record<string, unknown>>().notNull().default({}),
  sensitivePaths: text('sensitive_paths').array().notNull().default([]),
  cloneUrl: text('clone_url'),
  // M4a (IN-74, IN-75): where the repository comes from, the last protection check, an approved override.
  source: text('source').$type<'local' | 'github'>().notNull().default('local'),
  protection: jsonb('protection').$type<{ protected: boolean; findings: string[]; checkedAt: string } | null>(),
  protectionOverrideApprovalId: uuid('protection_override_approval_id'),
  createdAt: tz('created_at').notNull().defaultNow(),
  updatedAt: tz('updated_at').notNull().defaultNow(),
  version: integer('version').notNull().default(0),
});
export type RepositoryRow = typeof repositories.$inferSelect;

export const tasks = pgTable('tasks', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull(),
  key: text('key').notNull(),
  kind: text('kind').$type<TaskKind>().notNull(),
  type: text('type').$type<'feature' | 'bugfix' | 'infrastructure'>(),
  parentId: uuid('parent_id'),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  priority: text('priority').$type<'P0' | 'P1' | 'P2' | 'P3'>().notNull().default('P2'),
  requiredRole: text('required_role').$type<RequiredRole>(),
  repositoryId: uuid('repository_id'),
  status: taskStatusEnum('status').notNull().default('CREATED'),
  statusBeforeBlock: taskStatusEnum('status_before_block'),
  blockedReason: text('blocked_reason'),
  reviewCycles: integer('review_cycles').notNull().default(0),
  qaCycles: integer('qa_cycles').notNull().default(0),
  commentRounds: integer('comment_rounds').notNull().default(0),
  spec: jsonb('spec').$type<Record<string, unknown>>().notNull().default({}),
  planApprovalId: uuid('plan_approval_id'),
  createdByActor: jsonb('created_by_actor').$type<Record<string, unknown>>().notNull(),
  createdAt: tz('created_at').notNull().defaultNow(),
  updatedAt: tz('updated_at').notNull().defaultNow(),
  version: integer('version').notNull().default(0),
});
export type TaskRow = typeof tasks.$inferSelect;

export const acceptanceCriteria = pgTable('acceptance_criteria', {
  id: uuid('id').primaryKey(),
  taskId: uuid('task_id').notNull(),
  ref: text('ref').notNull(),
  text: text('text').notNull(),
  position: integer('position').notNull(),
});
export type AcceptanceCriterionRow = typeof acceptanceCriteria.$inferSelect;

export const taskDependencies = pgTable(
  'task_dependencies',
  {
    taskId: uuid('task_id').notNull(),
    dependsOnId: uuid('depends_on_id').notNull(),
    kind: text('kind').notNull().default('finish_to_start'),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.dependsOnId] })],
);

export const taskTransitions = pgTable('task_transitions', {
  id: uuid('id').primaryKey(),
  taskId: uuid('task_id').notNull(),
  fromStatus: taskStatusEnum('from_status').notNull(),
  toStatus: taskStatusEnum('to_status').notNull(),
  actor: jsonb('actor').$type<Record<string, unknown>>().notNull(),
  reason: text('reason'),
  evidence: jsonb('evidence').$type<Array<{ type: string; id: string }>>().notNull().default([]),
  runId: uuid('run_id'),
  taskVersion: integer('task_version').notNull(),
  occurredAt: tz('occurred_at').notNull().defaultNow(),
});
export type TaskTransitionRow = typeof taskTransitions.$inferSelect;

// ───────────── Agent registry + LLM accounting (M2b, migrations/0003_agents.sql) ─────────────
export type RoleClass = 'management' | 'developer' | 'reviewer' | 'qa' | 'security' | 'release' | 'system';
export const agents = pgTable('agents', {
  id: uuid('id').primaryKey(),
  key: text('key').notNull(),
  displayName: text('display_name').notNull(),
  roleClass: text('role_class').$type<RoleClass>().notNull(),
  enabled: boolean('enabled').notNull().default(true),
  activeVersionId: uuid('active_version_id'),
  createdAt: tz('created_at').notNull().defaultNow(),
  updatedAt: tz('updated_at').notNull().defaultNow(),
});
export type AgentRow = typeof agents.$inferSelect;

export const promptVersions = pgTable('prompt_versions', {
  id: uuid('id').primaryKey(),
  agentId: uuid('agent_id'),
  version: text('version').notNull(),
  sha256: text('sha256').notNull(),
  body: text('body').notNull(),
  createdAt: tz('created_at').notNull().defaultNow(),
});

export const agentVersions = pgTable('agent_versions', {
  id: uuid('id').primaryKey(),
  agentId: uuid('agent_id').notNull(),
  version: text('version').notNull(),
  definition: jsonb('definition').$type<Record<string, unknown>>().notNull(),
  promptVersionId: uuid('prompt_version_id').notNull(),
  publishedAt: tz('published_at').notNull().defaultNow(),
  publishedBy: uuid('published_by'),
});
export type AgentVersionRow = typeof agentVersions.$inferSelect;

export type AssignmentRole = 'author' | 'reviewer' | 'qa' | 'security' | 'planner';
export const assignments = pgTable('assignments', {
  id: uuid('id').primaryKey(),
  taskId: uuid('task_id').notNull(),
  agentId: uuid('agent_id').notNull(),
  role: text('role').$type<AssignmentRole>().notNull(),
  assignedBy: jsonb('assigned_by').$type<Record<string, unknown>>().notNull(),
  active: boolean('active').notNull().default(true),
  createdAt: tz('created_at').notNull().defaultNow(),
});
export type AssignmentRow = typeof assignments.$inferSelect;

export const llmCalls = pgTable('llm_calls', {
  id: uuid('id').primaryKey(),
  eventId: uuid('event_id').notNull(),
  runId: uuid('run_id').notNull(),
  step: integer('step').notNull(),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  inputTokens: integer('input_tokens').notNull(),
  outputTokens: integer('output_tokens').notNull(),
  cachedTokens: integer('cached_tokens').notNull().default(0),
  cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
  costUsd: numeric('cost_usd', { precision: 12, scale: 6 }).notNull(),
  latencyMs: integer('latency_ms').notNull(),
  stopReason: text('stop_reason'),
  error: text('error'),
  occurredAt: tz('occurred_at').notNull(),
});
export type LlmCallRow = typeof llmCalls.$inferSelect;

export const modelPrices = pgTable(
  'model_prices',
  {
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    effectiveFrom: date('effective_from', { mode: 'string' }).notNull(),
    inputPerMtok: numeric('input_per_mtok', { precision: 10, scale: 4 }).notNull(),
    outputPerMtok: numeric('output_per_mtok', { precision: 10, scale: 4 }).notNull(),
    cachedInputPerMtok: numeric('cached_input_per_mtok', { precision: 10, scale: 4 }),
  },
  (t) => [primaryKey({ columns: [t.provider, t.model, t.effectiveFrom] })],
);
export type ModelPriceRow = typeof modelPrices.$inferSelect;

export const auditSchema = pgSchema('audit');
export const auditEvents = auditSchema.table('events', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  id: uuid('id').notNull(),
  occurredAt: tz('occurred_at').notNull(),
  actor: jsonb('actor').$type<Record<string, unknown>>().notNull(),
  action: text('action').notNull(),
  projectId: uuid('project_id'),
  subjectType: text('subject_type'),
  subjectId: text('subject_id'),
  data: jsonb('data').$type<Record<string, unknown>>().notNull(),
  traceId: text('trace_id'),
  prevHash: bytea('prev_hash').notNull(),
  hash: bytea('hash').notNull(),
});

export const memoryDocuments = pgTable('memory_documents', {
  id: uuid('id').primaryKey(),
  scope: text('scope').$type<'organization' | 'project' | 'task'>().notNull(),
  projectId: uuid('project_id'),
  taskId: uuid('task_id'),
  kind: text('kind').notNull(),
  title: text('title').notNull(),
  bodyMd: text('body_md').notNull(),
  source: jsonb('source').$type<Record<string, unknown>>().notNull(),
  status: text('status').$type<'proposed' | 'active' | 'superseded' | 'archived'>().notNull().default('active'),
  pinned: boolean('pinned').notNull().default(false),
  supersedesId: uuid('supersedes_id'),
  contentSha256: text('content_sha256').notNull(),
  approvalId: uuid('approval_id'),
  indexedSha256: text('indexed_sha256'),
  indexedAt: tz('indexed_at'),
  indexedModel: text('indexed_model'),
  createdAt: tz('created_at').notNull().defaultNow(),
  updatedAt: tz('updated_at').notNull().defaultNow(),
});
export type MemoryDocumentRow = typeof memoryDocuments.$inferSelect;

export const memoryChunks = pgTable('memory_chunks', {
  id: uuid('id').primaryKey(),
  documentId: uuid('document_id').notNull(),
  scope: text('scope').$type<'organization' | 'project' | 'task'>().notNull(),
  projectId: uuid('project_id'),
  taskId: uuid('task_id'),
  ordinal: integer('ordinal').notNull(),
  content: text('content').notNull(),
  tokenCount: integer('token_count').notNull(),
  embedding: vector('embedding', 1024).notNull(),
  embeddingModel: text('embedding_model').notNull(),
  // Generated column (to_tsvector('english', content)): read-only, never written by the app.
  tsv: text('tsv').generatedAlwaysAs(sql`to_tsvector('english', content)`),
});

// ───────────── M3a: workspaces (doc 08, IN-47) ─────────────
export type WorkspaceStatus = 'PROVISIONING' | 'READY' | 'IN_USE' | 'SUSPENDED' | 'TEARING_DOWN' | 'DELETED' | 'ERROR';
export const workspaces = pgTable('workspaces', {
  id: uuid('id').primaryKey(),
  taskId: uuid('task_id').notNull(),
  repositoryId: uuid('repository_id').notNull(),
  mode: text('mode').$type<'write' | 'read_only'>().notNull(),
  branch: text('branch').notNull(),
  baseSha: text('base_sha').notNull(),
  headSha: text('head_sha'),
  commitsAhead: integer('commits_ahead').notNull().default(0), // M3e: as the executor last reported (IN-63)
  headDirty: boolean('head_dirty').notNull().default(false),
  hostPath: text('host_path').notNull(),
  sandboxImage: text('sandbox_image').notNull(),
  containerId: text('container_id'),
  status: text('status').$type<WorkspaceStatus>().notNull(),
  error: text('error'),
  lastUsedAt: tz('last_used_at'),
  createdAt: tz('created_at').notNull().defaultNow(),
  updatedAt: tz('updated_at').notNull().defaultNow(),
  version: integer('version').notNull().default(0),
});
export type WorkspaceRow = typeof workspaces.$inferSelect;

export const artifacts = pgTable('artifacts', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id'),
  runId: uuid('run_id'),
  kind: text('kind').notNull(),
  mediaType: text('media_type').notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  sha256: text('sha256').notNull(),
  storagePath: text('storage_path').notNull(),
  redacted: boolean('redacted').notNull().default(false),
  retentionUntil: tz('retention_until'),
  createdAt: tz('created_at').notNull().defaultNow(),
  /** U-16 retention (IN-121): content gone by policy; the executor's bytes removed. */
  purgedAt: tz('purged_at'),
  contentDeletedAt: tz('content_deleted_at'),
});

export const testRuns = pgTable('test_runs', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  runId: uuid('run_id').notNull(),
  headSha: text('head_sha').notNull(),
  suite: text('suite').notNull(),
  argv: text('argv').array().notNull(),
  sandboxImage: text('sandbox_image').notNull(),
  exitCode: integer('exit_code'),
  passed: integer('passed'),
  failed: integer('failed'),
  skipped: integer('skipped'),
  durationMs: integer('duration_ms').notNull(),
  stdoutArtifactId: uuid('stdout_artifact_id'),
  stderrArtifactId: uuid('stderr_artifact_id'),
  junitArtifactId: uuid('junit_artifact_id'),
  executorSignature: text('executor_signature').notNull(),
  startedAt: tz('started_at').notNull(),
  timedOut: boolean('timed_out').notNull(),
  dirty: boolean('dirty').notNull(),
  scriptsChanged: boolean('scripts_changed').notNull(),
  freshInstall: boolean('fresh_install').notNull().default(false), // M3d (I3)
  record: jsonb('record').$type<Record<string, unknown>>().notNull(),
  createdAt: tz('created_at').notNull().defaultNow(),
});
export type TestRunRow = typeof testRuns.$inferSelect;

// ───────────── M4a: GitHub App (IN-74, IN-76) ─────────────
export const githubInstallations = pgTable('github_installations', {
  id: uuid('id').primaryKey(),
  installationId: bigint('installation_id', { mode: 'number' }).notNull(),
  accountLogin: text('account_login').notNull(),
  accountType: text('account_type').notNull(),
  permissions: jsonb('permissions').$type<Record<string, string>>().notNull().default({}),
  events: text('events').array().notNull().default([]),
  repositorySelection: text('repository_selection'),
  suspendedAt: tz('suspended_at'),
  deletedAt: tz('deleted_at'),
  createdAt: tz('created_at').notNull().defaultNow(),
  updatedAt: tz('updated_at').notNull().defaultNow(),
});
export type GithubInstallationRow = typeof githubInstallations.$inferSelect;

export type WebhookStatus = 'received' | 'processed' | 'ignored' | 'failed';
export const webhookDeliveries = pgTable('webhook_deliveries', {
  deliveryId: text('delivery_id').primaryKey(),
  event: text('event').notNull(),
  action: text('action'),
  installationId: bigint('installation_id', { mode: 'number' }),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  signatureValid: boolean('signature_valid').notNull(),
  status: text('status').$type<WebhookStatus>().notNull(),
  receivedAt: tz('received_at').notNull().defaultNow(),
  processedAt: tz('processed_at'),
  error: text('error'),
});
export type WebhookDeliveryRow = typeof webhookDeliveries.$inferSelect;

// ───────────── M4b: pull requests (IN-79) ─────────────
export type PullRequestState = 'open' | 'closed' | 'merged';
export const pullRequests = pgTable('pull_requests', {
  id: uuid('id').primaryKey(),
  taskId: uuid('task_id').notNull(),
  repositoryId: uuid('repository_id').notNull(),
  number: integer('number').notNull(),
  githubNodeId: text('github_node_id').notNull(),
  url: text('url').notNull(),
  title: text('title').notNull(),
  headBranch: text('head_branch').notNull(),
  baseBranch: text('base_branch').notNull(),
  headSha: text('head_sha').notNull(),
  baseSha: text('base_sha').notNull(),
  state: text('state').$type<PullRequestState>().notNull(),
  draft: boolean('draft').notNull().default(false),
  authorAgentId: uuid('author_agent_id').notNull(),
  bodySha256: text('body_sha256'),
  /** IN-155: the description the platform wrote (null for pull requests opened before it). */
  body: text('body'),
  mergedSha: text('merged_sha'),
  mergedByLogin: text('merged_by_login'),
  mergedAt: tz('merged_at'),
  lastSyncedAt: tz('last_synced_at').notNull(),
  /** IN-84: the ETags of the last pull request and check-suites answers, and GitHub's `updated_at` (ordering). */
  etag: text('etag'),
  checksEtag: text('checks_etag'),
  githubUpdatedAt: tz('github_updated_at'),
  /** M5c (IN-103): the head classified as security-sensitive, and the reasons. */
  securitySha: text('security_sha'),
  securityReasons: jsonb('security_reasons').$type<string[]>(),
  createdAt: tz('created_at').notNull().defaultNow(),
  updatedAt: tz('updated_at').notNull().defaultNow(),
});
export type PullRequestRow = typeof pullRequests.$inferSelect;

export const prCommits = pgTable('pr_commits', {
  pullRequestId: uuid('pull_request_id').notNull(),
  sha: text('sha').notNull(),
  runId: uuid('run_id'),
  pushedAt: tz('pushed_at').notNull(),
}, (t) => [primaryKey({ columns: [t.pullRequestId, t.sha] })]);

// ───────────── M5a: reviews (IN-87) ─────────────
export type ReviewKind = 'code' | 'security';
export type ReviewOutcome = 'APPROVED' | 'APPROVED_WITH_COMMENTS' | 'CHANGES_REQUESTED' | 'REJECTED' | 'PASS' | 'PASS_WITH_FINDINGS' | 'BLOCK';
export const reviews = pgTable('reviews', {
  id: uuid('id').primaryKey(),
  pullRequestId: uuid('pull_request_id').notNull(),
  runId: uuid('run_id').notNull(),
  reviewerAgentId: uuid('reviewer_agent_id').notNull(),
  kind: text('kind').$type<ReviewKind>().notNull(),
  headSha: text('head_sha').notNull(),
  outcome: text('outcome').$type<ReviewOutcome>().notNull(),
  summary: text('summary').notNull(),
  report: jsonb('report').$type<Record<string, unknown>>().notNull(),
  githubReviewId: bigint('github_review_id', { mode: 'number' }),
  stale: boolean('stale').notNull().default(false),
  createdAt: tz('created_at').notNull().defaultNow(),
});
export type ReviewRow = typeof reviews.$inferSelect;

export const reviewFindings = pgTable('review_findings', {
  id: uuid('id').primaryKey(),
  reviewId: uuid('review_id').notNull(),
  severity: text('severity').notNull(),
  category: text('category').notNull(),
  file: text('file'),
  line: integer('line'),
  title: text('title').notNull(),
  rationale: text('rationale').notNull(),
  suggestion: text('suggestion'),
  blocking: boolean('blocking').notNull(),
  status: text('status').notNull().default('open'),
  resolvedInSha: text('resolved_in_sha'),
  resolutionNote: text('resolution_note'),
});
export type ReviewFindingRow = typeof reviewFindings.$inferSelect;

// ───────────── M5c: security (IN-102) ─────────────
export interface ScannerFindingJson { ruleId: string; severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'; title: string; file?: string; line?: number; cwe?: string }
export const scannerRuns = pgTable('scanner_runs', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  runId: uuid('run_id').notNull(),
  headSha: text('head_sha').notNull(),
  scanner: text('scanner').notNull(),
  version: text('version').notNull(),
  exitCode: integer('exit_code'),
  status: text('status').$type<'ok' | 'failed' | 'unavailable'>().notNull(),
  findings: jsonb('findings').$type<ScannerFindingJson[]>().notNull(),
  reportArtifactId: uuid('report_artifact_id').notNull(),
  durationMs: integer('duration_ms').notNull(),
  executorSignature: text('executor_signature').notNull(),
  record: jsonb('record').$type<Record<string, unknown>>().notNull(),
  startedAt: tz('started_at').notNull(),
  createdAt: tz('created_at').notNull().defaultNow(),
});
export type ScannerRunRow = typeof scannerRuns.$inferSelect;
export const securityFindings = pgTable('security_findings', {
  id: uuid('id').primaryKey(),
  reviewId: uuid('review_id'),
  repositoryId: uuid('repository_id').notNull(),
  headSha: text('head_sha').notNull(),
  source: text('source').$type<'scanner' | 'manual'>().notNull(),
  scanner: text('scanner'),
  scannerRunId: uuid('scanner_run_id'),
  cwe: text('cwe'),
  severity: text('severity').$type<'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'>().notNull(),
  file: text('file'),
  line: integer('line'),
  title: text('title').notNull(),
  details: jsonb('details').$type<Record<string, unknown>>().notNull(),
  status: text('status').$type<'open' | 'fixed' | 'false_positive' | 'accepted_risk'>().notNull().default('open'),
  createdAt: tz('created_at').notNull().defaultNow(),
});
export type SecurityFindingRow = typeof securityFindings.$inferSelect;

// ───────────── M5b: QA (IN-94) ─────────────
export const qaReports = pgTable('qa_reports', {
  id: uuid('id').primaryKey(),
  taskId: uuid('task_id').notNull(),
  pullRequestId: uuid('pull_request_id').notNull(),
  runId: uuid('run_id').notNull(),
  headSha: text('head_sha').notNull(),
  verdict: text('verdict').$type<'PASSED' | 'FAILED'>().notNull(),
  report: jsonb('report').$type<Record<string, unknown>>().notNull(),
  allCriteriaVerified: boolean('all_criteria_verified').notNull(),
  stale: boolean('stale').notNull().default(false),
  createdAt: tz('created_at').notNull().defaultNow(),
});
export type QaReportRow = typeof qaReports.$inferSelect;

export const bugReports = pgTable('bug_reports', {
  id: uuid('id').primaryKey(),
  qaReportId: uuid('qa_report_id').notNull(),
  taskId: uuid('task_id').notNull(),
  title: text('title').notNull(),
  severity: text('severity').notNull(),
  body: jsonb('body').$type<Record<string, unknown>>().notNull(),
  testRunId: uuid('test_run_id'),
  status: text('status').notNull().default('open'),
  reproductionRunId: uuid('reproduction_run_id'),
  reproductionTestRunId: uuid('reproduction_test_run_id'),
  reproduced: boolean('reproduced'),
  createdAt: tz('created_at').notNull().defaultNow(),
});
export type BugReportRow = typeof bugReports.$inferSelect;

/** IN-85: the CI check suites GitHub reports on a pull request's head. */
export const prCheckSuites = pgTable('pr_check_suites', {
  id: uuid('id').primaryKey(),
  pullRequestId: uuid('pull_request_id').notNull(),
  headSha: text('head_sha').notNull(),
  githubSuiteId: bigint('github_suite_id', { mode: 'number' }).notNull(),
  appSlug: text('app_slug').notNull(),
  status: text('status').notNull(),
  conclusion: text('conclusion'),
  updatedAt: tz('updated_at').notNull().defaultNow(),
}, (t) => [unique().on(t.pullRequestId, t.githubSuiteId)]);

export const schema = {
  users, userSessions, agentRuns, runEvents, outboxEvents, deadLetters, workerHeartbeats, auditEvents,
  projects, approvals, requirementDocuments, repositories, tasks, acceptanceCriteria, taskDependencies, taskTransitions,
  agents, promptVersions, agentVersions, assignments, llmCalls, modelPrices, memoryDocuments, memoryChunks, workspaces,
  artifacts, testRuns, githubInstallations, webhookDeliveries, pullRequests, prCommits, prCheckSuites, reviews, reviewFindings, qaReports, bugReports, scannerRuns, securityFindings,
};

// ---- M6a: imported eval results (0018_agent_evals.sql) ----
export const agentEvalResults = pgTable('agent_eval_results', {
  id: uuid('id').primaryKey(),
  agentKey: text('agent_key').notNull(),
  agentVersion: text('agent_version').notNull(),
  promptSha256: text('prompt_sha256').notNull(),
  provider: text('provider').notNull(),
  suite: text('suite').notNull(),
  passed: boolean('passed').notNull(),
  summary: jsonb('summary').$type<Record<string, unknown>>().notNull(),
  results: jsonb('results').$type<unknown[]>().notNull(),
  ranAt: timestamp('ran_at', { withTimezone: true }).notNull(),
  importedAt: timestamp('imported_at', { withTimezone: true }).notNull().defaultNow(),
});
