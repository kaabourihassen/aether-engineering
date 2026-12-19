/**
 * Drizzle table definitions. MUST mirror migrations/*.sql (SQL is authoritative; this is the typed view).
 * test/integration/schema-sync.test.ts checks the columns against the live migrated database.
 */
import {
  bigint,
  bigserial,
  boolean,
  customType,
  inet,
  integer,
  jsonb,
  numeric,
  pgSchema,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer<ArrayBufferLike> }>({ dataType: () => 'bytea' });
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
  promptSha256: text('prompt_sha256').notNull(),
  outputSchema: text('output_schema').notNull(),
  modelPolicy: jsonb('model_policy').$type<{ primary: string; fallback?: string }>().notNull(),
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
  },
  (t) => [primaryKey({ columns: [t.runId, t.id] })],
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

export const schema = { users, userSessions, agentRuns, runEvents, outboxEvents, deadLetters, workerHeartbeats, auditEvents };
