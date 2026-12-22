import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, type SQL } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { AuditService } from '../audit/audit.service.js';
import { AuthService } from '../auth/auth.service.js';
import { newId } from '../common/ids.js';
import { problems } from '../common/problem.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import { WorkflowHooks } from '../workflow/policy-hooks.js';
import { type ApprovalKind, type ApprovalRow, type ApprovalStatus, approvals, memoryDocuments, projectPlans, pullRequests, tasks } from '../database/schema.js';
import { retryOnConflict } from '../database/tx-retry.js';

/** Decisions that need a fresh TOTP code when the user has TOTP enabled (doc 10 §3, doc 12 T22). */
export const STEP_UP_KINDS: ReadonlySet<ApprovalKind> = new Set(['merge', 'release', 'deployment', 'sensitive_operation', 'resume_escalated']);

export interface ApprovalRequest {
  projectId: string;
  kind: ApprovalKind;
  subjectType: string;
  subjectId: string;
  summary: string;
  details: Record<string, unknown>;
  requestedBy: Actor;
  boundSha?: string;
}

/**
 * Minimal approvals (M2a). A decision only records the human's answer: it never transitions a task itself. Callers
 * pass the approval id to a transition and the workflow guard reads it back from the database.
 */
export type ApprovalSubject =
  | { type: 'project_plan'; plan: Record<string, unknown>; status: string }
  | { type: 'memory_document'; kind: string; title: string; status: string; bodyMd: string }
  | null;

@Injectable()
export class ApprovalsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly auth: AuthService,
    private readonly hooks: WorkflowHooks,
  ) {}

  async request(tx: Tx, input: ApprovalRequest): Promise<ApprovalRow> {
    const [row] = await tx
      .insert(approvals)
      .values({
        id: newId(),
        projectId: input.projectId,
        kind: input.kind,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        boundSha: input.boundSha ?? null,
        summary: input.summary,
        details: input.details,
        requestedBy: input.requestedBy,
      })
      .returning();
    await this.audit.append(tx, {
      actor: input.requestedBy, action: 'approval.requested', projectId: input.projectId, subject: { type: 'approval', id: row!.id },
      data: { kind: input.kind, subjectType: input.subjectType, subjectId: input.subjectId, boundSha: input.boundSha ?? null },
    });
    return row!;
  }

  async decide(id: string, decision: 'approve' | 'reject', userId: string, note?: string, totpCode?: string): Promise<ApprovalRow> {
    const current = await this.get(id);
    if (current.status !== 'pending') throw problems.conflict('INVALID_TRANSITION', `Approval is already ${current.status}`);
    // M5d (doc 12 T18): a rejected merge goes back to the developer with the PO's note.
    if (current.kind === 'merge' && decision === 'reject' && !note?.trim()) {
      throw problems.validation([{ path: 'note', message: 'a merge rejection needs a note for the developer' }]);
    }
    const mfaVerified = STEP_UP_KINDS.has(current.kind) ? await this.auth.verifyStepUp(userId, totpCode) : false;
    const status: ApprovalStatus = decision === 'approve' ? 'approved' : 'rejected';
    const stale = await retryOnConflict(() => this.db.transaction(async (tx) => {
      // M5d (IN-108): a merge approval is approved only for the head it is bound to, while the task awaits it.
      if (current.kind === 'merge' && decision === 'approve') {
        const why = await this.mergeStale(tx, current);
        if (why) {
          await this.supersede(tx, id, { type: 'human', userId }, why);
          return why;
        }
      }
      return null;
    }));
    if (stale) throw problems.conflict('STALE_APPROVAL', `${stale}: this approval no longer applies; the task asks again for its head`);
    return retryOnConflict(() => this.db.transaction(async (tx) => {
      // The status predicate makes concurrent decisions race-safe: exactly one update matches.
      const [row] = await tx
        .update(approvals)
        .set({ status, decidedBy: userId, decidedAt: new Date(), decisionNote: note ?? null, mfaVerified })
        .where(and(eq(approvals.id, id), eq(approvals.status, 'pending')))
        .returning();
      if (!row) throw problems.conflict('INVALID_TRANSITION', 'Approval was decided concurrently');
      await this.audit.append(tx, {
        actor: { type: 'human', userId }, action: `approval.${status}`, projectId: row.projectId, subject: { type: 'approval', id },
        data: { kind: row.kind, subjectType: row.subjectType, subjectId: row.subjectId, mfaVerified, note: note ?? null },
      });
      await this.hooks.approvalDecided(tx, row);
      return row;
    }));
  }

  /** Why a merge approval no longer applies, or null: the task must await it and the PR head must be its bound SHA. */
  private async mergeStale(tx: Tx, approval: ApprovalRow): Promise<string | null> {
    const [task] = await tx.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, approval.subjectId)).for('update');
    if (task?.status !== 'AWAITING_HUMAN_APPROVAL') return `the task is ${task?.status ?? 'gone'}`;
    const [pr] = await tx
      .select({ headSha: pullRequests.headSha, state: pullRequests.state })
      .from(pullRequests)
      .where(eq(pullRequests.taskId, approval.subjectId))
      .orderBy(desc(pullRequests.createdAt))
      .limit(1);
    if (pr?.state !== 'open') return `the pull request is ${pr?.state ?? 'missing'}`;
    return pr.headSha === approval.boundSha ? null : `the pull request head is ${pr.headSha.slice(0, 7)}, not ${approval.boundSha?.slice(0, 7)}`;
  }

  /** A pending approval whose subject was replaced (IN-34); deciding it afterwards is a 409. Returns whether it was pending. */
  async supersede(tx: Tx, id: string, actor: Actor, reason: string): Promise<boolean> {
    const [row] = await tx.update(approvals).set({ status: 'superseded' }).where(and(eq(approvals.id, id), eq(approvals.status, 'pending'))).returning();
    if (row) await this.audit.append(tx, { actor, action: 'approval.superseded', projectId: row.projectId, subject: { type: 'approval', id }, data: { kind: row.kind, reason } });
    return !!row;
  }

  /** `GET /approvals/{id}`: the approval and what it decides on — the plan, or the ADR document (IN-43). */
  async detail(id: string): Promise<ApprovalRow & { subject: ApprovalSubject }> {
    const approval = await this.get(id);
    if (approval.subjectType === 'project_plan') {
      const [plan] = await this.db.select({ plan: projectPlans.plan, status: projectPlans.status }).from(projectPlans).where(eq(projectPlans.id, approval.subjectId));
      return { ...approval, subject: plan ? { type: 'project_plan', plan: plan.plan as Record<string, unknown>, status: plan.status } : null };
    }
    if (approval.subjectType === 'memory_document') {
      const [doc] = await this.db
        .select({ kind: memoryDocuments.kind, title: memoryDocuments.title, status: memoryDocuments.status, bodyMd: memoryDocuments.bodyMd })
        .from(memoryDocuments)
        .where(eq(memoryDocuments.id, approval.subjectId));
      return { ...approval, subject: doc ? { type: 'memory_document', ...doc } : null };
    }
    return { ...approval, subject: null };
  }

  async get(id: string): Promise<ApprovalRow> {
    const [row] = await this.db.select().from(approvals).where(eq(approvals.id, id));
    if (!row) throw problems.notFound('Approval');
    return row;
  }

  async list(filter: { status?: ApprovalStatus; projectId?: string }): Promise<ApprovalRow[]> {
    const conds: SQL[] = [];
    if (filter.status) conds.push(eq(approvals.status, filter.status));
    if (filter.projectId) conds.push(eq(approvals.projectId, filter.projectId));
    return this.db.select().from(approvals).where(and(...conds)).orderBy(desc(approvals.createdAt)).limit(200);
  }
}
