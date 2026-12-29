import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleInit } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { ApprovalsService } from '../approvals/approvals.service.js';
import type { Actor } from '../audit/audit-hash.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import { type ApprovalRow, approvals, tasks, type TaskRow } from '../database/schema.js';
import { retryOnConflict } from '../database/tx-retry.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { WorkflowHooks } from '../workflow/policy-hooks.js';
import { ESCALATED } from '../workflow/task-state-machine.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import { WorkspacesService } from '../workspaces/workspaces.service.js';

const RESUME = 'tasks.resume_escalated';
const ACTOR: Actor = { type: 'system', component: 'quality' };

/**
 * IN-150 (LW-58, 2026-12-29: "needs a resume_escalated approval decided by the PO"): an ESCALATED block is lifted
 * only with an approved `resume_escalated` approval (doc 12 T22), but nothing asked for one. Now the escalation asks
 * the PO (a catch-up at start asks for tasks escalated before); approving it with a fresh TOTP code updates the task
 * branch from the default branch (as an unblock does, IN-144) and lifts the block to where it was, with fresh cycles;
 * the decision note reaches the developer as the PO's note. A rejection leaves the task blocked.
 */
@Injectable()
export class EscalationApprovalPolicy implements OnModuleInit, OnApplicationBootstrap {
  private readonly logger = new Logger(EscalationApprovalPolicy.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly hooks: WorkflowHooks,
    private readonly workflow: WorkflowService,
    private readonly approvals: ApprovalsService,
    private readonly outbox: OutboxService,
    private readonly workspaces: WorkspacesService,
  ) {}

  onModuleInit(): void {
    this.hooks.onTaskTransitioned(async (tx, task) => {
      if (task.status === 'BLOCKED' && task.blockedReason === ESCALATED) await this.ask(tx, task);
    });
    this.hooks.onApprovalDecided(async (tx, a) => {
      if (a.kind !== 'resume_escalated' || a.status !== 'approved' || a.subjectType !== 'task' || !a.decidedBy) return;
      await this.outbox.enqueue(tx, { type: RESUME, destination: `workflow:${RESUME}`, payload: { approvalId: a.id } });
    });
    this.hooks.onEffect(RESUME, (p) => this.resume(String(p.approvalId)));
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!this.config.BACKGROUND_JOBS) return;
    try {
      await this.catchUp();
    } catch (err) {
      this.logger.warn(`escalation catch-up failed: ${(err as Error).message}`);
    }
  }

  /** Escalated tasks with no live resume approval get one (tasks escalated before this release). */
  async catchUp(): Promise<void> {
    const rows = await this.db.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.status, 'BLOCKED'), eq(tasks.blockedReason, ESCALATED)));
    for (const r of rows) {
      await retryOnConflict(() => this.db.transaction(async (tx) => {
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, r.id)).for('update');
        if (task?.status === 'BLOCKED' && task.blockedReason === ESCALATED) await this.ask(tx, task);
      }));
    }
  }

  private async ask(tx: Tx, task: TaskRow): Promise<void> {
    const live = await tx
      .select({ id: approvals.id })
      .from(approvals)
      .where(and(eq(approvals.subjectType, 'task'), eq(approvals.subjectId, task.id), eq(approvals.kind, 'resume_escalated'), eq(approvals.status, 'pending')))
      .limit(1);
    if (live.length) return;
    await this.approvals.request(tx, {
      projectId: task.projectId, kind: 'resume_escalated', subjectType: 'task', subjectId: task.id, requestedBy: ACTOR,
      summary: `Resume escalated ${task.key}: ${task.title}`.slice(0, 500),
      details: { statusBeforeBlock: task.statusBeforeBlock, reviewCycles: task.reviewCycles, qaCycles: task.qaCycles },
    });
  }

  async resume(approvalId: string): Promise<void> {
    const [a] = await this.db.select().from(approvals).where(eq(approvals.id, approvalId));
    if (!a || a.status !== 'approved' || !a.decidedBy) return;
    const actor: Actor = { type: 'human', userId: a.decidedBy };
    const [before] = await this.db.select().from(tasks).where(eq(tasks.id, a.subjectId));
    if (before?.status !== 'BLOCKED' || before.blockedReason !== ESCALATED || !before.statusBeforeBlock) return;
    await this.workspaces.updateFromBase(before.id, actor); // as an unblock does (IN-144); never throws
    await retryOnConflict(() => this.db.transaction(async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, a.subjectId)).for('update');
      if (task?.status !== 'BLOCKED' || task.blockedReason !== ESCALATED || !task.statusBeforeBlock) return;
      await this.workflow.transition({
        taskId: task.id, to: task.statusBeforeBlock, actor, expectedVersion: task.version, approvalId: a.id,
        reason: decisionNote(a),
      }, tx);
    }));
  }
}

function decisionNote(a: ApprovalRow): string {
  return a.decisionNote?.trim() || 'Resumed by the Product Owner (resume_escalated approval).';
}
