import { Global, Injectable, Module } from '@nestjs/common';
import type { AgentRunResult } from '@aether/contracts';
import type { Tx } from '../database/database.module.js';
import type { AgentRunRow, ApprovalRow } from '../database/schema.js';

export interface RunError {
  class: 'TRANSIENT_INFRA' | 'LIMIT_EXCEEDED' | 'OUTPUT_SCHEMA_VIOLATION' | 'POLICY_DENIED' | 'AGENT_BLOCKED' | 'FATAL';
  code: string;
  message: string;
}

/** Inside complete()'s transaction, before the status is written. Returning an error turns SUCCEEDED into FAILED. */
export type RunCompletingHook = (tx: Tx, run: AgentRunRow, result: AgentRunResult) => Promise<{ error?: RunError } | void>;
/** Inside the decision's transaction, after the approval row is updated. A throw rolls the decision back. */
export type ApprovalDecidedHook = (tx: Tx, approval: ApprovalRow) => Promise<void>;

/**
 * Where workflow policies attach to run completion and approval decisions (doc 03 §3: policies decide).
 * Nest has no multi-providers, so policies register themselves here at module init.
 */
@Injectable()
export class WorkflowHooks {
  private readonly completing: RunCompletingHook[] = [];
  private readonly decided: ApprovalDecidedHook[] = [];

  onRunCompleting(hook: RunCompletingHook): () => void {
    this.completing.push(hook);
    return () => this.completing.splice(this.completing.indexOf(hook), 1);
  }

  onApprovalDecided(hook: ApprovalDecidedHook): () => void {
    this.decided.push(hook);
    return () => this.decided.splice(this.decided.indexOf(hook), 1);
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
