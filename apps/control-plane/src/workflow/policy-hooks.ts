import { Global, Injectable, Module } from '@nestjs/common';
import type { AgentRunResult } from '@aether/contracts';
import type { Tx } from '../database/database.module.js';
import type { AgentRunRow, ApprovalRow, RepositoryRow, TaskRow, TaskStatus } from '../database/schema.js';

export interface RunError {
  class: 'TRANSIENT_INFRA' | 'LIMIT_EXCEEDED' | 'OUTPUT_SCHEMA_VIOLATION' | 'POLICY_DENIED' | 'AGENT_BLOCKED' | 'FATAL';
  code: string;
  message: string;
}

/** Inside complete()'s transaction, before the status is written. Returning an error turns SUCCEEDED into FAILED. */
export type RunCompletingHook = (tx: Tx, run: AgentRunRow, result: AgentRunResult) => Promise<{ error?: RunError } | void>;
/** Inside the decision's transaction, after the approval row is updated. A throw rolls the decision back. */
export type ApprovalDecidedHook = (tx: Tx, approval: ApprovalRow) => Promise<void>;
/** Inside complete()'s transaction, after the final status is written. */
export type RunCompletedHook = (tx: Tx, run: AgentRunRow) => Promise<void>;
/** Inside the transition's transaction, after the task row is updated. */
export type TaskTransitionedHook = (tx: Tx, task: TaskRow, from: TaskStatus) => Promise<void>;
/** Inside claim()'s transaction (savepoint), after a QUEUED run became CLAIMED. A 4xx is audited, never fails the claim. */
export type RunClaimedHook = (tx: Tx, run: AgentRunRow) => Promise<void>;
/** Before complete()'s transaction, outside any transaction: for network work a completing hook then reads (IN-64). */
export type BeforeCompleteHook = (run: AgentRunRow, result: AgentRunResult) => Promise<void>;
/** In its own transaction, after a task's write workspace became READY (IN-64). */
export type WorkspaceReadyHook = (tx: Tx, taskId: string) => Promise<void>;
/** Inside the enabling transaction, after a repository became enabled (IN-129). */
export type RepositoryEnabledHook = (tx: Tx, repository: RepositoryRow) => Promise<void>;
/** IN-136: a repository was updated; `fields` are the patched ones. */
export type RepositoryUpdatedHook = (tx: Tx, repository: RepositoryRow, fields: string[]) => Promise<void>;
/** A dispatched `workflow:<type>` outbox effect (after commit, outside any transaction). A throw makes the relay retry. */
export type EffectHandler = (payload: Record<string, unknown>) => Promise<void>;

/**
 * Where workflow policies attach to run completion and approval decisions (doc 03 §3: policies decide).
 * Nest has no multi-providers, so policies register themselves here at module init.
 */
@Injectable()
export class WorkflowHooks {
  private readonly completing: RunCompletingHook[] = [];
  private readonly decided: ApprovalDecidedHook[] = [];
  private readonly completed: RunCompletedHook[] = [];
  private readonly transitioned: TaskTransitionedHook[] = [];
  private readonly effects = new Map<string, EffectHandler>();
  private readonly claimed: RunClaimedHook[] = [];
  private readonly beforeCompleting: BeforeCompleteHook[] = [];
  private readonly ready: WorkspaceReadyHook[] = [];
  private readonly repoEnabled: RepositoryEnabledHook[] = [];
  private readonly repoUpdated: RepositoryUpdatedHook[] = [];

  onRepositoryUpdated(hook: RepositoryUpdatedHook): () => void {
    this.repoUpdated.push(hook);
    return () => this.repoUpdated.splice(this.repoUpdated.indexOf(hook), 1);
  }

  async repositoryUpdated(tx: Tx, repository: RepositoryRow, fields: string[]): Promise<void> {
    for (const hook of [...this.repoUpdated]) await hook(tx, repository, fields);
  }

  onRepositoryEnabled(hook: RepositoryEnabledHook): () => void {
    this.repoEnabled.push(hook);
    return () => this.repoEnabled.splice(this.repoEnabled.indexOf(hook), 1);
  }

  async repositoryEnabled(tx: Tx, repository: RepositoryRow): Promise<void> {
    for (const hook of [...this.repoEnabled]) await hook(tx, repository);
  }

  onRunClaimed(hook: RunClaimedHook): () => void {
    this.claimed.push(hook);
    return () => this.claimed.splice(this.claimed.indexOf(hook), 1);
  }

  onBeforeComplete(hook: BeforeCompleteHook): () => void {
    this.beforeCompleting.push(hook);
    return () => this.beforeCompleting.splice(this.beforeCompleting.indexOf(hook), 1);
  }

  onWorkspaceReady(hook: WorkspaceReadyHook): () => void {
    this.ready.push(hook);
    return () => this.ready.splice(this.ready.indexOf(hook), 1);
  }

  async runClaimed(tx: Tx, run: AgentRunRow): Promise<void> {
    for (const hook of [...this.claimed]) await hook(tx, run);
  }

  async beforeComplete(run: AgentRunRow, result: AgentRunResult): Promise<void> {
    for (const hook of [...this.beforeCompleting]) await hook(run, result);
  }

  async workspaceReady(tx: Tx, taskId: string): Promise<void> {
    for (const hook of [...this.ready]) await hook(tx, taskId);
  }

  onRunCompleting(hook: RunCompletingHook): () => void {
    this.completing.push(hook);
    return () => this.completing.splice(this.completing.indexOf(hook), 1);
  }

  onApprovalDecided(hook: ApprovalDecidedHook): () => void {
    this.decided.push(hook);
    return () => this.decided.splice(this.decided.indexOf(hook), 1);
  }

  onRunCompleted(hook: RunCompletedHook): () => void {
    this.completed.push(hook);
    return () => this.completed.splice(this.completed.indexOf(hook), 1);
  }

  onTaskTransitioned(hook: TaskTransitionedHook): () => void {
    this.transitioned.push(hook);
    return () => this.transitioned.splice(this.transitioned.indexOf(hook), 1);
  }

  /** One consumer per effect type (doc 12 effects such as scheduler.notify). */
  onEffect(type: string, handler: EffectHandler): () => void {
    this.effects.set(type, handler);
    return () => this.effects.delete(type);
  }

  /** Returns false when no consumer handles `type` yet. */
  async effect(type: string, payload: Record<string, unknown>): Promise<boolean> {
    const handler = this.effects.get(type);
    if (!handler) return false;
    await handler(payload);
    return true;
  }

  async runCompleted(tx: Tx, run: AgentRunRow): Promise<void> {
    for (const hook of [...this.completed]) await hook(tx, run);
  }

  async taskTransitioned(tx: Tx, task: TaskRow, from: TaskStatus): Promise<void> {
    for (const hook of [...this.transitioned]) await hook(tx, task, from);
  }

  /** The first hook error wins; later hooks are not consulted once the run is failing. */
  async runCompleting(tx: Tx, run: AgentRunRow, result: AgentRunResult): Promise<RunError | undefined> {
    for (const hook of [...this.completing]) {
      const verdict = await hook(tx, run, result);
      if (verdict?.error) return verdict.error;
    }
    return undefined;
  }

  async approvalDecided(tx: Tx, approval: ApprovalRow): Promise<void> {
    for (const hook of [...this.decided]) await hook(tx, approval);
  }
}

@Global()
@Module({ providers: [WorkflowHooks], exports: [WorkflowHooks] })
export class WorkflowHooksModule {}
