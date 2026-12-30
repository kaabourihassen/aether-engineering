import { Inject, Injectable } from '@nestjs/common';
import { AgentRegistryService } from '../agents/agent-registry.service.js';
import { resolveModelPolicy, UnknownModelAlias } from '../agents/model-policy.js';
import { PricingService, type RunPrice } from '../agents/pricing.service.js';
import {
  type AgentRunResult,
  assertContract,
  type ClaimResponse,
  type HeartbeatRequest,
  type HeartbeatResponse,
  type RunEventBatch,
  type RunFailureReport,
} from '@aether/contracts';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { AuditService } from '../audit/audit.service.js';
import { CapabilityTokensService, type VerifiedCapability } from '../auth/capability-tokens.service.js';
import { canonicalJson } from '../common/canonical-json.js';
import { newId, sha256Hex } from '../common/ids.js';
import { ProblemException, problems } from '../common/problem.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import { isUniqueViolation } from '../database/pg-errors.js';
import { retryOnConflict } from '../database/tx-retry.js';
import { type AgentRunRow, agentRuns, agents, deadLetters, llmCalls, outboxEvents, type ProjectRow, projects, type RunStatus, runEvents, tasks, workspaces } from '../database/schema.js';
import { WorkersService } from '../health/health.module.js';
import type { Queue } from 'bullmq';
import { AGENT_RUNS_QUEUE } from '../queue/queue.module.js';
import { currentTraceparent, OutboxService } from '../outbox/outbox.service.js';
import { type RunError, WorkflowHooks } from '../workflow/policy-hooks.js';
import { BudgetService, type BudgetState } from '../budgets/budget.service.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import { BUDGET_EXCEEDED } from '../workflow/task-state-machine.js';
import { canTransition, infraRetryDelayMs, usageLimitRetryAt, isActive, statusFromResult, TERMINAL_STATUSES } from './run-state.js';

const TOKEN_RENEW_BEFORE_MS = 5 * 60_000;

export interface CreateRunInput {
  agentKey: string;
  purpose: string;
  input: Record<string, unknown>;
}

/** A run a workflow policy starts (doc 05 §4 activation rules): scoped to a project (and task), idempotent by key. */
/** IN-58: tools that need a running sandbox container; runs allowed them are not claimed while Docker is down. */
const SANDBOX_TOOLS: ReadonlySet<string> = new Set(['ws.exec', 'qa.run_suite']);

export interface WorkflowRunInput extends CreateRunInput {
  projectId: string;
  taskId?: string;
  idempotencyKey: string;
}

@Injectable()
export class RunsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly tokens: CapabilityTokensService,
    private readonly registry: AgentRegistryService,
    private readonly pricing: PricingService,
    private readonly hooks: WorkflowHooks,
    private readonly workers: WorkersService,
    private readonly budgets: BudgetService,
    private readonly workflow: WorkflowService,
    @Inject(AGENT_RUNS_QUEUE) private readonly queue: Queue,
  ) {}

  // ───────────────────────── Public (Product Owner) ─────────────────────────

  async create(userId: string, body: CreateRunInput, idempotencyKey: string): Promise<{ run: AgentRunRow; created: boolean }> {
    const key = `api:${userId}:${idempotencyKey}`;
    const requestHash = sha256Hex(canonicalJson(body));

    const existing = await this.findByIdempotencyKey(key);
    if (existing) return this.idempotentReplay(existing, requestHash);
    const agent = await this.resolveAgentForRun(body.agentKey, body.purpose);

    const id = newId();
    const actor: Actor = { type: 'human', userId };
    try {
      const run = await this.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(agentRuns)
          .values({
            id,
            rootRunId: id,
            agentKey: agent.key,
            agentVersion: agent.version,
            agentVersionId: agent.versionId,
            promptSha256: agent.promptSha256,
            outputSchema: agent.outputSchema,
            modelPolicy: agent.modelPolicy,
            purpose: body.purpose,
            maxAttempts: this.config.RUN_MAX_ATTEMPTS,
            status: 'QUEUED',
            input: body.input,
            limits: agent.limits,
            allowedTools: agent.tools,
            idempotencyKey: key,
            requestHash,
            createdBy: actor,
            traceparent: currentTraceparent() ?? null, // links the run to its trace (UI → Jaeger)
          })
          .returning();
        await this.enqueueRun(tx, id, `${id}:attempt:1`);
        await this.audit.append(tx, { actor, action: 'run.created', subject: { type: 'agent_run', id }, data: { agent: `${agent.key}@${agent.version}`, purpose: body.purpose } });
        return row!;
      });
      return { run, created: true };
    } catch (err) {
      // Concurrent create with the same idempotency key: the unique index decides the winner.
      if (isUniqueViolation(err)) {
        const winner = await this.findByIdempotencyKey(key);
        if (winner) return this.idempotentReplay(winner, requestHash);
      }
      throw err;
    }
  }

  /**
   * Creates a run for a workflow policy inside the caller's transaction. A disabled agent is never run:
   * the skip is audited and null returned (the policy decides what that means). The same key returns the same run.
   */
  async createForWorkflow(tx: Tx, input: WorkflowRunInput, actor: Actor): Promise<AgentRunRow | null> {
    const key = `workflow:${input.idempotencyKey}`;
    const [existing] = await tx.select().from(agentRuns).where(eq(agentRuns.idempotencyKey, key));
    if (existing) return existing;
    const resolved = await this.registry.resolve(input.agentKey);
    if (!resolved.enabled) {
      await this.audit.append(tx, {
        actor, action: 'workflow.activation_skipped', projectId: input.projectId, subject: { type: 'project', id: input.projectId },
        data: { agentKey: input.agentKey, purpose: input.purpose, reason: 'agent disabled', idempotencyKey: input.idempotencyKey },
      });
      return null;
    }
    const agent = await this.resolveAgentForRun(input.agentKey, input.purpose);
    const id = newId();
    const [row] = await tx
      .insert(agentRuns)
      .values({
        id,
        rootRunId: id,
        agentKey: agent.key,
        agentVersion: agent.version,
        agentVersionId: agent.versionId,
        promptSha256: agent.promptSha256,
        outputSchema: agent.outputSchema,
        modelPolicy: agent.modelPolicy,
        purpose: input.purpose,
        projectId: input.projectId,
        taskId: input.taskId ?? null,
        maxAttempts: this.config.RUN_MAX_ATTEMPTS,
        status: 'QUEUED',
        input: input.input,
        limits: agent.limits,
        allowedTools: agent.tools,
        idempotencyKey: key,
        requestHash: sha256Hex(canonicalJson({ agentKey: input.agentKey, purpose: input.purpose, input: input.input })),
        createdBy: actor,
        traceparent: currentTraceparent() ?? null,
      })
      .returning();
    await this.enqueueRun(tx, id, `${id}:attempt:1`);
    await this.audit.append(tx, {
      actor, action: 'run.created', projectId: input.projectId, subject: { type: 'agent_run', id },
      data: { agent: `${agent.key}@${agent.version}`, purpose: input.purpose, ...(input.taskId ? { taskId: input.taskId } : {}) },
    });
    return row!;
  }

  async get(id: string): Promise<AgentRunRow> {
    const [run] = await this.db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!run) throw problems.notFound('Run');
    return run;
  }

  list(opts: { limit: number; rootRunId?: string; agentKey?: string; projectId?: string; taskId?: string; status?: RunStatus }): Promise<AgentRunRow[]> {
    return this.db
      .select()
      .from(agentRuns)
      .where(
        and(
          opts.rootRunId ? eq(agentRuns.rootRunId, opts.rootRunId) : undefined,
          opts.agentKey ? eq(agentRuns.agentKey, opts.agentKey) : undefined,
          opts.projectId ? eq(agentRuns.projectId, opts.projectId) : undefined,
          opts.taskId ? eq(agentRuns.taskId, opts.taskId) : undefined,
          opts.status ? eq(agentRuns.status, opts.status) : undefined,
        ),
      )
      .orderBy(opts.rootRunId ? asc(agentRuns.attempt) : desc(agentRuns.queuedAt))
      .limit(opts.limit);
  }

  /** The LLM calls of a run, oldest first, with their metered cost (IN-19) — the run view's accounting (M2 AC 7). */
  async llmCallsOf(runId: string) {
    const rows = await this.db.select().from(llmCalls).where(eq(llmCalls.runId, runId)).orderBy(asc(llmCalls.occurredAt), asc(llmCalls.id));
    return rows.map((c) => ({
      model: c.model, inputTokens: c.inputTokens, outputTokens: c.outputTokens, cachedTokens: c.cachedTokens, costUsd: Number(c.costUsd),
      latencyMs: c.latencyMs, stopReason: c.stopReason, occurredAt: c.occurredAt,
    }));
  }

  async listEvents(runId: string, limit: number) {
    await this.get(runId);
    return this.db.select().from(runEvents).where(eq(runEvents.runId, runId)).orderBy(asc(runEvents.occurredAt), asc(runEvents.id)).limit(limit);
  }

  /**
   * Doc 09 `/runs/{id}/tool-calls/{toolCallId}` (M6c): one tool call from its started and finished events. The
   * runtime records the input's digest and a redacted output preview (≤ 4000 chars), not the full input or output.
   */
  async toolCall(runId: string, toolCallId: string) {
    await this.get(runId);
    const rows = await this.db
      .select({ type: runEvents.type, step: runEvents.step, payload: runEvents.payload, occurredAt: runEvents.occurredAt })
      .from(runEvents)
      .where(and(
        eq(runEvents.runId, runId),
        inArray(runEvents.type, ['tool_call_started', 'tool_call_finished']),
        sql`${runEvents.payload}->>'toolCallId' = ${toolCallId}`,
      ))
      .orderBy(asc(runEvents.seq));
    const start = rows.find((r) => r.type === 'tool_call_started');
    if (!start) throw problems.notFound('Tool call');
    const end = rows.find((r) => r.type === 'tool_call_finished');
    const str = (v: unknown) => (typeof v === 'string' ? v : null);
    return {
      toolCallId,
      tool: str(start.payload.tool) ?? '',
      step: start.step,
      startedAt: start.occurredAt.toISOString(),
      inputDigest: str(start.payload.inputDigest) ?? '',
      finishedAt: end ? end.occurredAt.toISOString() : null,
      ok: end && typeof end.payload.ok === 'boolean' ? end.payload.ok : null,
      errorCode: end ? str(end.payload.errorCode) : null,
      durationMs: end && typeof end.payload.durationMs === 'number' ? end.payload.durationMs : null,
      outputPreview: end ? str(end.payload.outputPreview) : null,
    };
  }

  async cancel(runId: string, userId: string): Promise<AgentRunRow> {
    return this.db.transaction(async (tx) => {
      const run = await this.lock(tx, runId);
      const actor: Actor = { type: 'human', userId };
      if (run.status === 'QUEUED' || run.status === 'PAUSED') {
        const updated = await this.setStatus(tx, run, 'CANCELLED', { finishedAt: new Date(), directive: 'cancel' });
        await this.audit.append(tx, { actor, action: 'run.cancelled', subject: { type: 'agent_run', id: runId } });
        await this.notifyCompleted(tx, updated);
        return updated;
      }
      if (!isActive(run.status)) throw problems.conflict('RUN_NOT_ACTIVE', `Run is ${run.status}`);
      const [updated] = await tx.update(agentRuns).set({ directive: 'cancel', updatedAt: new Date(), version: sql`${agentRuns.version} + 1` }).where(eq(agentRuns.id, runId)).returning();
      await this.audit.append(tx, { actor, action: 'run.cancel_requested', subject: { type: 'agent_run', id: runId } });
      return updated!;
    });
  }

  /**
   * A workflow policy stops a run it no longer wants (IN-34): a queued or paused run is cancelled now,
   * an active one gets the `cancel` directive at its next heartbeat. Finished runs are left alone.
   */
  async cancelForWorkflow(tx: Tx, runId: string, actor: Actor, reason: string): Promise<void> {
    const run = await this.lock(tx, runId);
    if (run.status === 'QUEUED' || run.status === 'PAUSED') {
      await this.setStatus(tx, run, 'CANCELLED', { finishedAt: new Date(), directive: 'cancel' });
      await this.audit.append(tx, { actor, action: 'run.cancelled', projectId: run.projectId, subject: { type: 'agent_run', id: runId }, data: { reason } });
    } else if (isActive(run.status)) {
      await tx.update(agentRuns).set({ directive: 'cancel', updatedAt: new Date(), version: sql`${agentRuns.version} + 1` }).where(eq(agentRuns.id, runId));
      await this.audit.append(tx, { actor, action: 'run.cancel_requested', projectId: run.projectId, subject: { type: 'agent_run', id: runId }, data: { reason } });
    }
  }

  async pause(runId: string, userId: string): Promise<AgentRunRow> {
    return this.db.transaction(async (tx) => {
      const run = await this.lock(tx, runId);
      if (!isActive(run.status)) throw problems.conflict('RUN_NOT_ACTIVE', `Only running runs can be paused (run is ${run.status})`);
      const [updated] = await tx.update(agentRuns).set({ directive: 'pause', updatedAt: new Date(), version: sql`${agentRuns.version} + 1` }).where(eq(agentRuns.id, runId)).returning();
      await this.audit.append(tx, { actor: { type: 'human', userId }, action: 'run.pause_requested', subject: { type: 'agent_run', id: runId } });
      return updated!;
    });
  }

  async resume(runId: string, userId: string): Promise<AgentRunRow> {
    return this.db.transaction(async (tx) => {
      const run = await this.lock(tx, runId);
      if (run.status !== 'PAUSED') throw problems.conflict('INVALID_TRANSITION', `Only paused runs can be resumed (run is ${run.status})`);
      // M6c: a run of a paused project waits for the project; resuming it alone would undo the project pause.
      if (run.projectId && (await this.projectStatus(tx, run.projectId)) === 'paused') {
        throw problems.conflict('PROJECT_PAUSED', 'The run belongs to a paused project: resume the project instead');
      }
      return this.requeuePaused(tx, run, { type: 'human', userId });
    });
  }

  /**
   * M6 AC 3 (doc 09 `/projects/{id}:pause`): the project stops all agent execution. Active runs get the `pause`
   * directive (their next heartbeat delivers it), queued runs are parked PAUSED, and claims are refused while the
   * project is paused (see `claim`). The scheduler already starts nothing for a project that is not active.
   */
  async pauseProject(projectId: string, userId: string): Promise<ProjectRow> {
    // Project then runs: a completing run locks itself then the project (task_seq), so a deadlock can abort either
    // side; Postgres picks the victim, and this side retries like `complete` does (review I-1).
    return retryOnConflict(() => this.db.transaction(async (tx) => {
      const project = await this.lockProject(tx, projectId);
      if (project.status !== 'active') throw problems.conflict('PROJECT_NOT_ACTIVE', `Only an active project can be paused (project is ${project.status})`);
      const actor: Actor = { type: 'human', userId };
      const runs = await tx.select().from(agentRuns)
        .where(and(eq(agentRuns.projectId, projectId), inArray(agentRuns.status, ['QUEUED', 'CLAIMED', 'RUNNING'])))
        .orderBy(asc(agentRuns.id))
        .for('update');
      let directed = 0;
      let paused = 0;
      for (const run of runs) {
        const subject = { type: 'agent_run', id: run.id };
        if (run.status === 'QUEUED') {
          await this.setStatus(tx, run, 'PAUSED', { directive: 'pause' });
          await this.audit.append(tx, { actor, action: 'run.paused', projectId, subject, data: { reason: 'project_paused' } });
          paused++;
        } else if (run.directive === 'continue') {
          await tx.update(agentRuns).set({ directive: 'pause', updatedAt: new Date(), version: sql`${agentRuns.version} + 1` }).where(eq(agentRuns.id, run.id));
          await this.audit.append(tx, { actor, action: 'run.pause_requested', projectId, subject, data: { reason: 'project_paused' } });
          directed++;
        }
      }
      const updated = await this.setProjectStatus(tx, projectId, 'paused');
      await this.audit.append(tx, { actor, action: 'project.paused', projectId, subject: { type: 'project', id: projectId }, data: { directed, paused } });
      return updated;
    }));
  }

  /** M6 AC 3: the project runs again; every paused run of the project is re-queued from its checkpoint. */
  async resumeProject(projectId: string, userId: string): Promise<ProjectRow> {
    return retryOnConflict(() => this.db.transaction(async (tx) => {
      const project = await this.lockProject(tx, projectId);
      if (project.status !== 'paused') throw problems.conflict('PROJECT_NOT_PAUSED', `Only a paused project can be resumed (project is ${project.status})`);
      const actor: Actor = { type: 'human', userId };
      const runs = await tx.select().from(agentRuns)
        .where(and(eq(agentRuns.projectId, projectId), inArray(agentRuns.status, ['PAUSED', 'CLAIMED', 'RUNNING'])))
        .orderBy(asc(agentRuns.id))
        .for('update');
      let resumed = 0;
      let continued = 0;
      for (const run of runs) {
        if (run.status === 'PAUSED') {
          await this.requeuePaused(tx, run, actor);
          resumed++;
        } else if (run.directive === 'pause') {
          // Review I-2: a run that has not heard the pause yet (no heartbeat since) simply carries on.
          await tx.update(agentRuns).set({ directive: 'continue', updatedAt: new Date(), version: sql`${agentRuns.version} + 1` }).where(eq(agentRuns.id, run.id));
          await this.audit.append(tx, { actor, action: 'run.pause_withdrawn', projectId, subject: { type: 'agent_run', id: run.id }, data: { reason: 'project_resumed' } });
          continued++;
        }
      }
      const updated = await this.setProjectStatus(tx, projectId, 'active');
      await this.audit.append(tx, { actor, action: 'project.resumed', projectId, subject: { type: 'project', id: projectId }, data: { resumed, continued } });
      return updated;
    }));
  }

  private async requeuePaused(tx: Tx, run: AgentRunRow, actor: Actor): Promise<AgentRunRow> {
    const updated = await this.setStatus(tx, run, 'QUEUED', { directive: 'continue', resumeFromCheckpoint: true, workerId: null, leaseExpiresAt: null, finishedAt: null });
    await this.enqueueRun(tx, run.id, `${run.id}:resume:${run.version + 1}`);
    await this.audit.append(tx, { actor, action: 'run.resumed', projectId: run.projectId ?? undefined, subject: { type: 'agent_run', id: run.id } });
    return updated;
  }

  private async lockProject(tx: Tx, projectId: string): Promise<ProjectRow> {
    const [project] = await tx.select().from(projects).where(eq(projects.id, projectId)).for('update');
    if (!project) throw problems.notFound('Project');
    return project;
  }

  private async setProjectStatus(tx: Tx, projectId: string, status: 'active' | 'paused'): Promise<ProjectRow> {
    const [row] = await tx.update(projects).set({ status, updatedAt: new Date(), version: sql`${projects.version} + 1` }).where(eq(projects.id, projectId)).returning();
    return row!;
  }

  private async projectStatus(tx: Tx, projectId: string): Promise<ProjectRow['status'] | undefined> {
    const [row] = await tx.select({ status: projects.status }).from(projects).where(eq(projects.id, projectId));
    return row?.status;
  }

  // ───────────────────────── Internal (agent runtime) ─────────────────────────

  async claim(runId: string, workerId: string): Promise<ClaimResponse> {
    const docker = await this.workers.executorState(); // IN-58, read before the run lock (no lock held over it)
    const outcome = await this.db.transaction(async (tx) => {
      const run = await this.lock(tx, runId);
      const reclaim = run.status === 'CLAIMED' && run.workerId === workerId; // lost claim response, same worker retries
      if (run.status !== 'QUEUED' && !reclaim) {
        throw problems.conflict('RUN_NOT_CLAIMABLE', `Run is ${run.status}`, { status: run.status });
      }
      // IN-22: a queued run of an agent disabled since creation is cancelled, never executed. The cancellation must
      // commit, so the refusal is thrown after the transaction.
      // A queued run pinned to a version that is no longer active (a redeploy moved on) is cancelled too: the runtime
      // no longer ships that version's files, so it could only fail.
      const [agentRow] = await tx.select({ enabled: agents.enabled, activeVersionId: agents.activeVersionId }).from(agents).where(eq(agents.key, run.agentKey));
      const refusal = !agentRow || run.status !== 'QUEUED'
        ? null
        : !agentRow.enabled
          ? { code: 'AGENT_DISABLED', message: `Agent ${run.agentKey} is disabled` }
          : run.agentVersionId && run.agentVersionId !== agentRow.activeVersionId
            ? { code: 'AGENT_VERSION_RETIRED', message: `${run.agentKey}@${run.agentVersion} is no longer the active version` }
            : null;
      // M6c: a queued run of a paused project is parked PAUSED (project resume re-queues it). The project row is
      // read under the run lock: a concurrent project pause either already sees this run QUEUED (and parks it) or
      // has committed `paused` before this read.
      if (!reclaim && run.projectId && (await this.projectStatus(tx, run.projectId)) === 'paused') {
        await this.setStatus(tx, run, 'PAUSED', { directive: 'pause' });
        await this.audit.append(tx, { actor: { type: 'service', service: 'agent_runtime' }, action: 'run.paused', projectId: run.projectId, subject: { type: 'agent_run', id: runId }, data: { reason: 'project_paused' } });
        return { refused: false as const, deferred: false as const, projectPaused: true as const };
      }
      if (refusal) {
        await this.setStatus(tx, run, 'CANCELLED', { error: { class: 'POLICY_DENIED', ...refusal }, finishedAt: new Date() });
        await this.audit.append(tx, { actor: { type: 'service', service: 'agent_runtime' }, action: 'run.cancelled', subject: { type: 'agent_run', id: runId }, data: { reason: refusal.code } });
        return { refused: true as const, deferred: false as const, agentKey: run.agentKey, ...refusal };
      }
      // M7c (TH10, U-15): a run whose task or project budget is spent is not started; the task waits for the PO.
      if (run.projectId && !reclaim) await this.budgets.lockProject(tx, run.projectId);
      const budget = run.projectId ? await this.budgets.state(tx, run.projectId, run.taskId, { exceptRootRunId: run.rootRunId }) : null;
      if (!reclaim && budget?.exhausted) return await this.refuseOverBudget(tx, run, budget);
      // Final review I2: what is left is held by runs in flight (their cost limits); this one waits QUEUED for them.
      if (!reclaim && budget?.heldByRunsInFlight) {
        await this.enqueueRun(tx, runId, `${runId}:budget:${Date.now()}`, new Date(Date.now() + this.config.SANDBOX_GATE_RETRY_MS));
        await this.audit.append(tx, {
          actor: { type: 'system', component: 'budgets' }, action: 'run.deferred', projectId: run.projectId ?? undefined,
          subject: { type: 'agent_run', id: runId }, data: { reason: 'BUDGET_RESERVED', retryMs: this.config.SANDBOX_GATE_RETRY_MS },
        });
        return { refused: false as const, deferred: false as const, budgetWait: true as const };
      }
      // IN-58: a sandbox run waits QUEUED while no executor reports Docker up; it is dispatched again later.
      if (!reclaim && docker === 'down' && run.allowedTools.some((tool) => SANDBOX_TOOLS.has(tool))) {
        const [earlier] = await tx
          .select({ id: outboxEvents.id })
          .from(outboxEvents)
          .where(and(eq(outboxEvents.type, 'run.dispatch'), sql`${outboxEvents.payload}->>'idempotencyKey' LIKE ${`${runId}:gate:%`}`))
          .limit(1);
        await this.enqueueRun(tx, runId, `${runId}:gate:${Date.now()}`, new Date(Date.now() + this.config.SANDBOX_GATE_RETRY_MS));
        if (!earlier) {
          await this.audit.append(tx, {
            actor: { type: 'system', component: 'runs' }, action: 'run.deferred', projectId: run.projectId ?? undefined,
            subject: { type: 'agent_run', id: runId }, data: { reason: 'SANDBOX_UNAVAILABLE', retryMs: this.config.SANDBOX_GATE_RETRY_MS },
          });
        }
        return { deferred: true as const };
      }
      const now = new Date();
      const leaseExpiresAt = new Date(now.getTime() + this.config.RUN_LEASE_SECONDS * 1000);
      const updated = reclaim
        ? (await tx.update(agentRuns).set({ leaseExpiresAt, updatedAt: now }).where(eq(agentRuns.id, runId)).returning())[0]!
        : await this.setStatus(tx, run, 'CLAIMED', { workerId, leaseExpiresAt, claimedAt: now });
      if (!reclaim) {
        await this.audit.append(tx, { actor: { type: 'service', service: 'agent_runtime' }, action: 'run.claimed', subject: { type: 'agent_run', id: runId }, data: { workerId, attempt: run.attempt } });
        await this.notifyClaimed(tx, updated);
      }
      const { token } = await this.issueToken(updated);
      const pricing = await this.pricingFor(updated, tx);
      const spent = await this.spentFor(updated, tx);
      return { refused: false as const, deferred: false as const, response: assertContract('ClaimResponse', {
        run: {
          runId: updated.id,
          attempt: updated.attempt,
          resumeFromCheckpoint: updated.resumeFromCheckpoint,
          agent: {
            key: updated.agentKey,
            version: updated.agentVersion,
            promptSha256: updated.promptSha256,
            outputSchema: updated.outputSchema,
            modelPolicy: updated.modelPolicy,
          },
          ...(updated.projectId ? { projectId: updated.projectId } : {}),
          ...(updated.taskId ? { taskId: updated.taskId } : {}),
          purpose: updated.purpose,
          input: updated.input,
          limits: budget ? capToBudget(updated.limits, budget, spent.costUsd) : updated.limits,
          allowedTools: updated.allowedTools,
          ...(pricing ? { pricing } : {}),
          spent,
        },
        capabilityToken: token,
        lease: { expiresAt: leaseExpiresAt.toISOString(), heartbeatIntervalSec: this.config.RUN_HEARTBEAT_INTERVAL_SECONDS },
      }) };
    });
    if ('budgetWait' in outcome) {
      throw problems.conflict('RUN_NOT_CLAIMABLE', 'BUDGET_RESERVED: what is left of the budget is held by runs in flight; the run stays queued and is dispatched again later', { status: 'QUEUED', reason: 'BUDGET_RESERVED' });
    }
    if ('budgetExceeded' in outcome) {
      throw problems.conflict('RUN_NOT_CLAIMABLE', outcome.message, { status: 'NEEDS_HUMAN', reason: BUDGET_EXCEEDED });
    }
    if ('projectPaused' in outcome) {
      throw problems.conflict('RUN_NOT_CLAIMABLE', 'PROJECT_PAUSED: the project is paused; the run waits PAUSED until the project resumes', { status: 'PAUSED', reason: 'PROJECT_PAUSED' });
    }
    if (outcome.deferred) {
      throw problems.conflict('RUN_NOT_CLAIMABLE', 'SANDBOX_UNAVAILABLE: no executor reports Docker up; the run stays queued and is dispatched again later', { status: 'QUEUED', reason: 'SANDBOX_UNAVAILABLE' });
    }
    if (outcome.refused) throw problems.conflict('RUN_NOT_CLAIMABLE', `${outcome.message}; the run was cancelled`, { status: 'CANCELLED', reason: outcome.code });
    return outcome.response;
  }

  /** Resolves the active version of an agent into what a run stores (IN-18, IN-21, IN-22). */
  private async resolveAgentForRun(key: string, purpose: string) {
    let resolved;
    try {
      resolved = await this.registry.resolve(key);
    } catch (e) {
      if (e instanceof ProblemException && e.getStatus() === 404) throw problems.validation([{ path: 'agentKey', message: `Unknown agent "${key}"` }]);
      throw e;
    }
    const def = resolved.definition;
    if (!resolved.enabled) throw problems.conflict('POLICY_DENIED', `Agent ${key} is disabled`);
    let model;
    try {
      model = resolveModelPolicy(def.model_policy, this.config.MODEL_ALIASES);
    } catch (e) {
      if (e instanceof UnknownModelAlias) throw problems.conflict('POLICY_DENIED', e.message);
      throw e;
    }
    if (def.limits.max_cost_usd > 0) {
      for (const ref of model.refs) {
        if (!(await this.pricing.priceFor(ref.provider, ref.model))) {
          throw problems.conflict('POLICY_DENIED', `No price for model ${ref.provider}/${ref.model}: the run's cost limit could not be enforced (IN-21)`);
        }
      }
    }
    return {
      key: def.key,
      version: def.version,
      versionId: resolved.version.id,
      promptSha256: resolved.promptSha256,
      outputSchema: def.purposes?.[purpose] ?? def.output_schema, // IN-32
      modelPolicy: model.policy,
      limits: { maxSteps: def.limits.max_steps, maxCostUsd: def.limits.max_cost_usd, wallClockSec: def.limits.wall_clock_s, maxOutputTokens: def.limits.max_output_tokens },
      tools: def.tools,
    };
  }

  /** M7c: the run goes NEEDS_HUMAN and its task BLOCKED(BUDGET_EXCEEDED), both audited; the claim is refused after commit. */
  private async refuseOverBudget(tx: Tx, run: AgentRunRow, budget: BudgetState) {
    const scope = budget.exhausted!;
    const spentLine = budget[scope]!;
    const message = `${BUDGET_EXCEEDED}: the ${scope} budget of $${spentLine.limitUsd} is spent ($${spentLine.spentUsd}); the PO can raise it and unblock the task`;
    await this.setStatus(tx, run, 'NEEDS_HUMAN', { error: { class: 'POLICY_DENIED', code: BUDGET_EXCEEDED, message }, finishedAt: new Date() });
    await this.audit.append(tx, {
      actor: { type: 'system', component: 'budgets' }, action: 'budget.exceeded', projectId: run.projectId ?? undefined,
      subject: { type: 'agent_run', id: run.id }, data: { scope, limitUsd: spentLine.limitUsd, spentUsd: spentLine.spentUsd, taskId: run.taskId },
    });
    if (run.taskId) {
      const [task] = await tx.select({ version: tasks.version, status: tasks.status }).from(tasks).where(eq(tasks.id, run.taskId)).for('update');
      if (task && !['DONE', 'REJECTED', 'CANCELLED', 'BLOCKED', 'FAILED'].includes(task.status)) {
        await this.workflow.transition({ taskId: run.taskId, to: 'BLOCKED', actor: { type: 'system', component: 'budgets' }, expectedVersion: task.version, reason: BUDGET_EXCEEDED }, tx);
      }
    }
    // Final review I4: the run ended (NEEDS_HUMAN): the policies' run-completed hooks see it, as for any other ending.
    const [ended] = await tx.select().from(agentRuns).where(eq(agentRuns.id, run.id));
    await this.notifyCompleted(tx, ended!);
    return { refused: false as const, deferred: false as const, budgetExceeded: true as const, message };
  }

  /** IN-19: prices the runtime uses for its own limit checks, keyed by model id. */
  /** What earlier attempts of this run (same root) already cost, per llm_calls: retries never get a fresh budget. */
  private async spentFor(run: AgentRunRow, tx: Tx): Promise<{ costUsd: number; outputTokens: number }> {
    const [row] = await tx
      .select({
        cost: sql<string>`coalesce(sum(${llmCalls.costUsd}), 0)`,
        output: sql<string>`coalesce(sum(${llmCalls.outputTokens}), 0)`,
      })
      .from(llmCalls)
      .innerJoin(agentRuns, eq(agentRuns.id, llmCalls.runId))
      .where(eq(agentRuns.rootRunId, run.rootRunId));
    return { costUsd: Number(row?.cost ?? 0), outputTokens: Number(row?.output ?? 0) };
  }

  private async pricingFor(run: AgentRunRow, tx: Tx): Promise<Record<string, RunPrice> | undefined> {
    const models = run.modelPolicy.models;
    if (!models) return undefined;
    const out: Record<string, RunPrice> = {};
    for (const [alias, model] of [[run.modelPolicy.primary, models.primary], [run.modelPolicy.fallback, models.fallback]] as const) {
      if (!alias || !model) continue;
      const ref = this.config.MODEL_ALIASES[alias];
      const row = await this.pricing.priceFor(ref?.provider ?? 'anthropic', model, new Date(), tx);
      if (row) out[model] = PricingService.toRunPrice(row);
    }
    return out;
  }

  async heartbeat(cap: VerifiedCapability, runId: string, body: HeartbeatRequest): Promise<HeartbeatResponse> {
    return this.db.transaction(async (tx) => {
      const run = await this.lockActive(tx, cap, runId);
      const now = new Date();
      const leaseExpiresAt = new Date(now.getTime() + this.config.RUN_LEASE_SECONDS * 1000);
      const updated = await this.setStatus(tx, run, run.status === 'CLAIMED' ? 'RUNNING' : run.status, {
        leaseExpiresAt,
        heartbeatCount: run.heartbeatCount + 1,
        lastStep: body.step,
        ...(run.status === 'CLAIMED' ? { startedAt: now } : {}),
      });
      const renew = cap.exp * 1000 - now.getTime() < TOKEN_RENEW_BEFORE_MS;
      return {
        directive: updated.directive,
        lease: { expiresAt: leaseExpiresAt.toISOString(), heartbeatIntervalSec: this.config.RUN_HEARTBEAT_INTERVAL_SECONDS },
        ...(renew ? { capabilityToken: (await this.issueToken(updated)).token } : {}),
      };
    });
  }

  async ingestEvents(cap: VerifiedCapability, runId: string, batch: RunEventBatch): Promise<{ accepted: number }> {
    return this.db.transaction(async (tx) => {
      const run = await this.lockActive(tx, cap, runId);
      if (run.status === 'CLAIMED') await this.setStatus(tx, run, 'RUNNING', { startedAt: new Date() });
      const inserted = await tx
        .insert(runEvents)
        .values(
          batch.events.map(({ eventId, at, step, type, ...rest }) => ({
            runId,
            id: eventId,
            step,
            type,
            payload: rest,
            occurredAt: new Date(at),
          })),
        )
        .onConflictDoNothing()
        .returning({ id: runEvents.id });
      for (const e of batch.events) {
        if (e.type === 'llm_call') await this.recordLlmCall(tx, runId, e);
      }
      return { accepted: inserted.length };
    });
  }

  /**
   * IN-19: the control plane is the cost authority. Each llm_call event becomes one immutable `llm_calls` row priced
   * from `model_prices` for the served model; whatever cost the runtime reported is ignored. Replays are no-ops.
   */
  private async recordLlmCall(tx: Tx, runId: string, e: Extract<RunEventBatch['events'][number], { type: 'llm_call' }>): Promise<void> {
    const provider = Object.values(this.config.MODEL_ALIASES).find((a) => a.model === e.model)?.provider ?? 'anthropic';
    const occurredAt = new Date(e.at);
    const price = await this.pricing.priceFor(provider, e.model, occurredAt, tx);
    const u = { inputTokens: e.usage.inputTokens, outputTokens: e.usage.outputTokens, cachedInputTokens: e.usage.cachedInputTokens, cacheWriteTokens: e.usage.cacheWriteTokens ?? 0 };
    const cost = price ? this.pricing.cost(u, price) : 0;
    const inserted = await tx
      .insert(llmCalls)
      .values({
        id: newId(),
        eventId: e.eventId,
        runId,
        step: e.step,
        provider,
        model: e.model,
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        cachedTokens: u.cachedInputTokens,
        cacheWriteTokens: u.cacheWriteTokens,
        costUsd: cost.toFixed(6),
        latencyMs: e.latencyMs,
        stopReason: e.stopReason,
        occurredAt,
      })
      .onConflictDoNothing({ target: llmCalls.eventId })
      .returning({ id: llmCalls.id });
    if (inserted.length && !price) {
      await this.audit.append(tx, {
        actor: { type: 'system', component: 'pricing' },
        action: 'run.cost_unpriced',
        subject: { type: 'agent_run', id: runId },
        data: { provider, model: e.model, eventId: e.eventId },
      });
    }
  }

  async complete(cap: VerifiedCapability, runId: string, result: AgentRunResult): Promise<AgentRunRow> {
    // IN-64: network work a completing hook depends on (the executor's head) happens before the transaction; a hook
    // that cannot do it throws 503 and the runtime sends the same completion again later.
    const [current] = await this.db.select().from(agentRuns).where(eq(agentRuns.id, runId));
    if (current && isActive(current.status)) {
      this.assertCapabilityFor(cap, current); // no side effect for another run's token (final review M1)
      await this.hooks.beforeComplete(current, result);
    }
    return retryOnConflict(() => this.db.transaction(async (tx) => {
      const run = await this.lock(tx, runId);
      this.assertCapabilityFor(cap, run);
      let target = statusFromResult(result.status);
      if (!isActive(run.status)) {
        if (run.status === target) return run; // idempotent retry of the same completion
        throw problems.conflict('RUN_NOT_ACTIVE', `Run is ${run.status}`);
      }
      if (!canTransition(run.status, target)) throw problems.conflict('INVALID_TRANSITION', `${run.status} → ${target}`);
      // Workflow policies validate a successful output before it is accepted (IN-33); a rejection fails the run.
      let error = (result.error as Record<string, unknown> | undefined) ?? null;
      if (target === 'SUCCEEDED') {
        const rejected = await this.policyVerdict(tx, run, result);
        if (rejected) {
          target = 'FAILED';
          error = { ...rejected };
        }
      }
      const now = new Date();
      // IN-19: when the run made LLM calls, its totals are the sums of the control plane's own llm_calls rows.
      const [sums] = await tx
        .select({
          calls: sql<number>`count(*)::int`,
          input: sql<number>`coalesce(sum(${llmCalls.inputTokens}), 0)::bigint`,
          output: sql<number>`coalesce(sum(${llmCalls.outputTokens}), 0)::bigint`,
          cached: sql<number>`coalesce(sum(${llmCalls.cachedTokens}), 0)::bigint`,
          cost: sql<string>`coalesce(sum(${llmCalls.costUsd}), 0)`,
        })
        .from(llmCalls)
        .where(eq(llmCalls.runId, runId));
      const u =
        sums && sums.calls > 0
          ? { ...result.usage, inputTokens: Number(sums.input), outputTokens: Number(sums.output), cachedInputTokens: Number(sums.cached), costUsd: Number(sums.cost), llmCalls: sums.calls }
          : result.usage;
      const updated = await this.setStatus(tx, run, target, {
        output: result.output ?? null,
        error,
        handoffs: result.handoffs,
        escalations: result.escalations,
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        cachedTokens: u.cachedInputTokens,
        costUsd: u.costUsd.toFixed(4),
        llmCalls: u.llmCalls,
        toolCalls: u.toolCalls,
        durationMs: u.durationMs,
        leaseExpiresAt: null,
        ...(target === 'PAUSED' ? { resumeFromCheckpoint: true } : { finishedAt: now }),
      });
      await this.audit.append(tx, {
        actor: { type: 'agent', agent: `${run.agentKey}@${run.agentVersion}`, runId },
        action: target === 'PAUSED' ? 'run.paused' : 'run.completed',
        subject: { type: 'agent_run', id: runId },
        data: { status: target, costUsd: u.costUsd, durationMs: u.durationMs, error: (error as { code?: string } | null)?.code },
      });
      await this.notifyCompleted(tx, updated);
      return updated;
    }));
  }

  /**
   * The workflow policies' verdict on a successful output (IN-33), in a savepoint: a policy that refuses the output
   * with a 4xx (e.g. task creation rejecting an agent-written field) fails the run with that reason and keeps none of
   * its changes, instead of failing the completion call and leaving the run to the reaper (review I1).
   */
  private async policyVerdict(tx: Tx, run: AgentRunRow, result: AgentRunResult): Promise<RunError | undefined> {
    try {
      return await tx.transaction((sp) => this.hooks.runCompleting(sp, run, result));
    } catch (e) {
      const refusal = clientRefusal(e);
      if (!refusal) throw e;
      // A policy may name the run error class of its refusal (M5a final review I2); the savepoint is rolled back either way.
      const named = e instanceof ProblemException ? (e.extra.runErrorClass as RunError['class'] | undefined) : undefined;
      return { class: named ?? (refusal.code === 'POLICY_DENIED' ? 'POLICY_DENIED' : 'OUTPUT_SCHEMA_VIOLATION'), code: refusal.code, message: refusal.message };
    }
  }

  /**
   * Run-completed hooks for a run that reached a final status, wherever that happened (complete, fail, cancel, reaper
   * escalation; review C1). The status is already decided: a hook's 4xx is audited, never turned into a failed call.
   */
  /** Run-claimed hooks (IN-64: T4). A hook's 4xx is audited; the claim stands. */
  private async notifyClaimed(tx: Tx, run: AgentRunRow): Promise<void> {
    try {
      await tx.transaction((sp) => this.hooks.runClaimed(sp, run));
    } catch (e) {
      const refusal = clientRefusal(e);
      if (!refusal) throw e;
      await this.audit.append(tx, {
        actor: { type: 'system', component: 'workflow' }, action: 'workflow.hook_failed', projectId: run.projectId ?? undefined,
        subject: { type: 'agent_run', id: run.id }, data: { status: run.status, code: refusal.code, message: refusal.message },
      });
    }
  }

  async notifyCompleted(tx: Tx, run: AgentRunRow): Promise<void> {
    try {
      await tx.transaction((sp) => this.hooks.runCompleted(sp, run));
    } catch (e) {
      const refusal = clientRefusal(e);
      if (!refusal) throw e;
      await this.audit.append(tx, {
        actor: { type: 'system', component: 'workflow' }, action: 'workflow.hook_failed', projectId: run.projectId ?? undefined,
        subject: { type: 'agent_run', id: run.id }, data: { status: run.status, code: refusal.code, message: refusal.message },
      });
    }
  }

  async fail(cap: VerifiedCapability, runId: string, report: RunFailureReport): Promise<AgentRunRow> {
    return retryOnConflict(() => this.db.transaction(async (tx) => {
      const run = await this.lockActive(tx, cap, runId);
      const actor: Actor = { type: 'service', service: 'agent_runtime' };
      // IN-157: a usage limit is not a failure of the run: it waits for the reset, its retry budget untouched.
      const limitedUntil = report.error.class === 'TRANSIENT_INFRA' ? usageLimitRetryAt(report.error.code, report.error.message) : null;
      if (limitedUntil) {
        const updated = await this.setStatus(tx, run, 'QUEUED', { workerId: null, leaseExpiresAt: null, resumeFromCheckpoint: true });
        await this.enqueueRun(tx, runId, `${runId}:usage-limit:${limitedUntil.toISOString()}`, limitedUntil);
        await this.audit.append(tx, { actor, action: 'run.usage_limited', subject: { type: 'agent_run', id: runId }, data: { until: limitedUntil.toISOString(), error: report.error } });
        return updated;
      }
      const failures = run.infraFailures + 1;
      const retryable = report.error.class === 'TRANSIENT_INFRA' && failures < this.config.RUN_MAX_INFRA_FAILURES;
      if (retryable) {
        const updated = await this.setStatus(tx, run, 'QUEUED', { infraFailures: failures, workerId: null, leaseExpiresAt: null, resumeFromCheckpoint: true });
        await this.enqueueRun(tx, runId, `${runId}:infra-retry:${failures}`, new Date(Date.now() + infraRetryDelayMs(failures)));
        await this.audit.append(tx, { actor, action: 'run.requeued', subject: { type: 'agent_run', id: runId }, data: { failures, error: report.error } });
        return updated;
      }
      const updated = await this.setStatus(tx, run, 'FAILED', { infraFailures: failures, error: { ...report.error }, leaseExpiresAt: null, finishedAt: new Date() });
      await tx.insert(deadLetters).values({ id: newId(), queue: 'agent-runs', jobId: runId, payload: { runId }, error: `${report.error.code}: ${report.error.message}`, attempts: failures });
      await this.audit.append(tx, { actor, action: 'run.failed', subject: { type: 'agent_run', id: runId }, data: { failures, error: report.error } });
      await this.notifyCompleted(tx, updated);
      return updated;
    }));
  }

  // ───────────────────────── Shared helpers ─────────────────────────

  /**
   * A new attempt of a run that ended (the reaper after a lost lease; a dead-letter retry, M6c): same spec, attempt + 1,
   * resumed from the checkpoint, attached to the original trace, queued. `maxAttempts` grows when a person retries
   * past the limit.
   */
  async newAttempt(tx: Tx, run: AgentRunRow, actor: Actor, idempotencyKey: string): Promise<string> {
    const id = newId();
    const attempt = run.attempt + 1;
    await tx.insert(agentRuns).values({
      id,
      rootRunId: run.rootRunId,
      parentRunId: run.id,
      projectId: run.projectId,
      taskId: run.taskId,
      agentKey: run.agentKey,
      agentVersion: run.agentVersion,
      promptSha256: run.promptSha256,
      outputSchema: run.outputSchema,
      modelPolicy: run.modelPolicy,
      purpose: run.purpose,
      attempt,
      maxAttempts: Math.max(run.maxAttempts, attempt),
      resumeFromCheckpoint: true,
      status: 'QUEUED',
      traceparent: run.traceparent, // retries stay attached to the original request's trace
      input: run.input,
      limits: run.limits,
      allowedTools: run.allowedTools,
      idempotencyKey,
      createdBy: actor,
    });
    await this.enqueueRun(tx, id, idempotencyKey);
    return id;
  }

  /**
   * M7c (doc 14 §4, Redis restart: no lost runs). A QUEUED run idle for RUN_REDISPATCH_AFTER_MS whose newest dispatched
   * job is no longer waiting in BullMQ (gone, or finished without the run starting) is dispatched again, audited
   * `run.redispatched`. A run with an undispatched outbox row is the relay's; a job still waiting or active is left.
   * The run is re-checked under its lock, so overlapping sweeps (or instances) dispatch it once.
   */
  async redispatchLost(): Promise<string[]> {
    const secs = this.config.RUN_REDISPATCH_AFTER_MS / 1000;
    const { rows } = await this.db.execute<{ run_id: string; job_id: string | null; pending: boolean }>(sql`
      SELECT r.id AS run_id, last.id AS job_id,
             EXISTS (SELECT 1 FROM outbox_events o WHERE o.type = 'run.dispatch' AND o.payload->>'runId' = r.id::text AND o.dispatched_at IS NULL) AS pending
      FROM agent_runs r
      LEFT JOIN LATERAL (
        SELECT o.id, o.dispatched_at FROM outbox_events o
        WHERE o.type = 'run.dispatch' AND o.payload->>'runId' = r.id::text AND o.dispatched_at IS NOT NULL
        ORDER BY o.dispatched_at DESC, o.created_at DESC LIMIT 1) last ON true
      WHERE r.status = 'QUEUED' AND r.updated_at < now() - make_interval(secs => ${secs})
        AND (last.dispatched_at IS NULL OR last.dispatched_at < now() - make_interval(secs => ${secs}))
      ORDER BY r.updated_at LIMIT 50`);
    const redispatched: string[] = [];
    for (const row of rows) {
      if (row.pending) continue;
      // Redis down: getJob would wait for it (maxRetriesPerRequest null); give up this pass instead.
      const job = row.job_id ? await withTimeout(this.queue.getJob(row.job_id), 5_000) : undefined;
      if (job && !['completed', 'failed'].includes(await job.getState())) continue;
      await this.db.transaction(async (tx) => {
        const run = await this.lock(tx, row.run_id);
        // Final review I1: another sweep (a slow one, or another instance) may have redispatched it since the read.
        if (run.status !== 'QUEUED' || run.updatedAt.getTime() > Date.now() - this.config.RUN_REDISPATCH_AFTER_MS) return;
        await this.enqueueRun(tx, run.id, `${run.id}:redispatch:${Date.now()}`);
        await tx.update(agentRuns).set({ updatedAt: new Date() }).where(eq(agentRuns.id, run.id));
        await this.audit.append(tx, {
          actor: { type: 'system', component: 'reaper' }, action: 'run.redispatched', projectId: run.projectId ?? undefined,
          subject: { type: 'agent_run', id: run.id }, data: { lostJobId: row.job_id },
        });
        redispatched.push(run.id);
      });
    }
    return redispatched;
  }

  async enqueueRun(tx: Tx, runId: string, idempotencyKey: string, availableAt?: Date): Promise<void> {
    await this.outbox.enqueue(tx, {
      type: 'run.dispatch',
      destination: 'queue:agent-runs',
      payload: { schemaVersion: '1', runId, idempotencyKey },
      availableAt,
    });
  }

  async lock(tx: Tx, runId: string): Promise<AgentRunRow> {
    const [run] = await tx.select().from(agentRuns).where(eq(agentRuns.id, runId)).for('update');
    if (!run) throw problems.notFound('Run');
    return run;
  }

  async setStatus(tx: Tx, run: AgentRunRow, to: RunStatus, extra: Partial<typeof agentRuns.$inferInsert> = {}): Promise<AgentRunRow> {
    if (to !== run.status && !canTransition(run.status, to)) throw problems.conflict('INVALID_TRANSITION', `${run.status} → ${to}`);
    const [updated] = await tx
      .update(agentRuns)
      .set({ ...extra, status: to, updatedAt: new Date(), version: sql`${agentRuns.version} + 1` })
      .where(and(eq(agentRuns.id, run.id), eq(agentRuns.version, run.version)))
      .returning();
    if (!updated) throw problems.conflict('VERSION_CONFLICT', 'Run was modified concurrently');
    return updated;
  }

  private async lockActive(tx: Tx, cap: VerifiedCapability, runId: string): Promise<AgentRunRow> {
    const run = await this.lock(tx, runId);
    this.assertCapabilityFor(cap, run);
    if (!isActive(run.status)) throw problems.conflict('RUN_NOT_ACTIVE', `Run is ${run.status}`);
    if (run.leaseExpiresAt && run.leaseExpiresAt.getTime() < Date.now()) {
      throw new ProblemException(409, 'LEASE_LOST', 'Lease expired', 'The run lease expired; stop work on this attempt');
    }
    return run;
  }

  private assertCapabilityFor(cap: VerifiedCapability, run: AgentRunRow): void {
    // A token is valid only for the exact run (attempt) it was issued for.
    if (cap.runId !== run.id) throw problems.forbidden('Capability token was issued for a different run');
  }

  private async issueToken(run: AgentRunRow) {
    const ws = run.taskId ? await this.usableWorkspaceOf(run.taskId) : undefined;
    return this.tokens.issue({
      sub: `run:${run.id}`,
      agt: `${run.agentKey}@${run.agentVersion}`,
      tools: run.allowedTools,
      ...(run.projectId ? { prj: run.projectId } : {}),
      ...(run.taskId ? { tsk: run.taskId } : {}),
      // IN-48: the executor serves only the workspace (and repository) named in the token, never one from a request body.
      ...(ws ? { wsp: ws.id, repo: ws.repositoryId } : {}),
      net: 'none',
    });
  }

  /** The task's write workspace, when the executor has it ready. */
  private async usableWorkspaceOf(taskId: string): Promise<{ id: string; repositoryId: string } | undefined> {
    const [ws] = await this.db
      .select({ id: workspaces.id, repositoryId: workspaces.repositoryId })
      .from(workspaces)
      .where(and(eq(workspaces.taskId, taskId), eq(workspaces.mode, 'write'), inArray(workspaces.status, ['READY', 'IN_USE'])))
      .limit(1);
    return ws;
  }

  private async findByIdempotencyKey(key: string): Promise<AgentRunRow | undefined> {
    const [run] = await this.db.select().from(agentRuns).where(eq(agentRuns.idempotencyKey, key)).limit(1);
    return run;
  }

  private idempotentReplay(run: AgentRunRow, requestHash: string) {
    if (run.requestHash !== requestHash) {
      throw problems.conflict('IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used with a different request body');
    }
    return { run, created: false };
  }
}

export { TERMINAL_STATUSES };

/** A 4xx problem raised by a workflow policy, as a run error's code and message (RunError.message maxLength 4000). */
function clientRefusal(e: unknown): { code: string; message: string } | undefined {
  if (!(e instanceof ProblemException) || e.getStatus() >= 500) return undefined;
  const errors = (e.extra.errors as Array<{ path: string; message: string }> | undefined)?.map((x) => `${x.path}: ${x.message}`) ?? [];
  return { code: e.code, message: [e.detail ?? e.message, ...errors].join('\n').slice(0, 4000) };
}

/**
 * M7c: the runtime's cost limit is lowered to what the task and project budgets have left (plus what this run's
 * earlier attempts already spent, which the runtime counts in), so its MAX_COST check stops the run at the budget.
 * An agent without a cost limit (no LLM calls, so no prices) keeps none; the claim-time check still applies to it.
 */
function capToBudget<L extends { maxCostUsd: number }>(limits: L, budget: BudgetState, spentUsd: number): L {
  if (!(limits.maxCostUsd > 0)) return limits;
  const room = Math.min(budget.project.remainingUsd, budget.task?.remainingUsd ?? Infinity);
  const cap = Math.floor((spentUsd + room) * 1e4) / 1e4;
  return cap < limits.maxCostUsd ? { ...limits, maxCostUsd: cap } : limits;
}

/** The promise's value, or a rejection after `ms` (the promise is left to settle on its own). */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error(`timed out after ${ms} ms`)), ms).unref())]);
}

