import type { AdrRevision, AgentRunResult } from '@aether/contracts';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { ApprovalsService } from '../approvals/approvals.service.js';
import { AuditService } from '../audit/audit.service.js';
import { newId } from '../common/ids.js';
import { problems } from '../common/problem.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import { acceptanceCriteria, type AgentRunRow, agentRuns, type ApprovalRow, approvals, memoryDocuments, tasks } from '../database/schema.js';
import { MemoryService } from '../memory/memory.service.js';
import { type RunError, WorkflowHooks } from '../workflow/policy-hooks.js';
import { renderAdr } from './architecture.policy.js';
import { PlanRunsService, UNFINISHED_RUN } from './plan-runs.service.js';
import { invalidOutput, outputErrors } from './planning.policy.js';
import { PLANNING_ACTOR } from './planning.service.js';

/** Tasks a revision may still rewrite: nothing has been started for them (no workspace, no branch). */
export const NOT_STARTED = ['CREATED', 'PLANNING', 'READY'] as const;

interface TaskText {
  title: string;
  objective: string;
  acceptanceCriteria: string[];
  likelyPaths: string[];
  testExpectations: string[];
}
interface RevisionInput {
  adr: { documentId: string; title: string; bodyMd: string };
  feedback: string;
  approvalId: string;
  /** One revise request: its retries carry it, so each request gets its own attempts (review I2). */
  requestedAt: string;
  tasks: Array<TaskText & { id: string; key: string }>;
}
type Request = Omit<RevisionInput, 'tasks' | 'adr'> & { projectId: string; documentId: string; title: string; bodyMd: string };
type TaskChange = AdrRevision['taskChanges'][number] & { key: string; before: TaskText };
const specText = (spec: Record<string, unknown>) => ({
  likelyPaths: Array.isArray(spec.likelyPaths) ? (spec.likelyPaths as string[]) : [],
  testExpectations: Array.isArray(spec.testExpectations) ? (spec.testExpectations as string[]) : [],
});
export interface RevisionDetails {
  supersedesDocumentId: string;
  approvalId: string;
  runId: string;
  feedback: string;
  adr: AdrRevision['adr'];
  taskChanges: TaskChange[];
}

const revisionOf = (a: ApprovalRow): RevisionDetails | undefined => (a.details as { revision?: RevisionDetails }).revision;
export const isRevisionApproval = (a: ApprovalRow): boolean => revisionOf(a) !== undefined;

/** The AdrRevision checks the schema cannot make: every task is one the run was given, at most once. */
export function revisionErrors(output: AdrRevision, given: ReadonlySet<string>): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  output.taskChanges.forEach((c, i) => {
    if (!given.has(c.taskId)) errors.push(`taskChanges[${i}].taskId ${c.taskId} is not one of the tasks given`);
    else if (seen.has(c.taskId)) errors.push(`taskChanges[${i}].taskId ${c.taskId} is listed twice`);
    seen.add(c.taskId);
  });
  return errors;
}

/**
 * IN-128: the PO revises an approved ADR. The TL writes a replacement and the new text of the tasks that have not
 * started; one `architecture` approval carries both. Approved: the old ADR is superseded and the tasks still not
 * started are rewritten. Rejected: nothing changes.
 */
@Injectable()
export class AdrRevisionPolicy implements OnModuleInit {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly hooks: WorkflowHooks,
    private readonly planRuns: PlanRunsService,
    private readonly approvals: ApprovalsService,
    private readonly memory: MemoryService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    this.hooks.onRunCompleting((tx, run, result) => this.onRevisionCompleting(tx, run, result));
    this.hooks.onApprovalDecided((tx, a) => this.onRevisionDecided(tx, a));
  }

  async revise(approvalId: string, note: string, actor: Actor): Promise<{ runId: string }> {
    const feedback = note.trim();
    if (!feedback) throw problems.validation([{ path: 'note', message: 'say what to change' }]);
    return this.db.transaction(async (tx) => {
      const [approval] = await tx.select().from(approvals).where(eq(approvals.id, approvalId)).for('update');
      if (!approval) throw problems.notFound(`Approval ${approvalId}`);
      if (approval.kind !== 'architecture' || approval.subjectType !== 'memory_document' || approval.status !== 'approved') {
        throw problems.conflict('GUARD_FAILED', 'Only an approved ADR can be revised');
      }
      const [doc] = await tx.select().from(memoryDocuments).where(eq(memoryDocuments.id, approval.subjectId)).for('update');
      if (doc?.kind !== 'adr' || doc.status !== 'active') throw problems.conflict('GUARD_FAILED', `The ADR is ${doc?.status ?? 'missing'}: only the active one can be revised`);
      if (await this.inProgress(tx, doc.id)) throw problems.conflict('REVISION_IN_PROGRESS', 'A revision of this ADR is already running or awaiting your decision');
      // Review I1: tasks the TL creates after the snapshot would keep the old decision, so planning must be over.
      if (await this.planning(tx, doc.projectId!)) {
        throw problems.conflict('GUARD_FAILED', 'The Tech Lead is still planning this project (architecture or story breakdowns): revise once it has finished');
      }

      const request: Request = { projectId: doc.projectId!, documentId: doc.id, title: doc.title, bodyMd: doc.bodyMd, feedback, approvalId, requestedAt: new Date().toISOString() };
      const run = await this.start(tx, request, {}, actor);
      if (!run) throw problems.conflict('POLICY_DENIED', 'The tech-lead agent is disabled: enable it to revise an ADR');
      await this.audit.append(tx, {
        actor, action: 'adr.revision_requested', projectId: doc.projectId, subject: { type: 'memory_document', id: doc.id },
        data: { approvalId, runId: run.id, note: feedback },
      });
      return { runId: run.id };
    });
  }

  private async inProgress(tx: Tx, documentId: string): Promise<boolean> {
    if ((await this.planRuns.unfinished(tx, `adr_revision:${documentId}`)) > 0) return true;
    const [pending] = await tx
      .select({ id: approvals.id })
      .from(approvals)
      .where(and(eq(approvals.kind, 'architecture'), eq(approvals.status, 'pending'), sql`${approvals.details}->'revision'->>'supersedesDocumentId' = ${documentId}`))
      .limit(1);
    return !!pending;
  }

  /** An unfinished TL architecture or breakdown run, or an ADR of the first architecture still awaiting the PO. */
  private async planning(tx: Tx, projectId: string): Promise<boolean> {
    const [run] = await tx
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(
        eq(agentRuns.projectId, projectId), eq(agentRuns.agentKey, 'tech-lead'), inArray(agentRuns.purpose, ['architecture', 'breakdown']),
        inArray(agentRuns.status, [...UNFINISHED_RUN]),
      ))
      .limit(1);
    if (run) return true;
    const [pending] = await tx
      .select({ id: approvals.id })
      .from(approvals)
      .where(and(eq(approvals.projectId, projectId), eq(approvals.kind, 'architecture'), eq(approvals.status, 'pending'), sql`NOT (${approvals.details} ? 'revision')`))
      .limit(1);
    return !!pending;
  }

  private async start(tx: Tx, r: Request, extra: Record<string, unknown>, actor: Actor): Promise<AgentRunRow | null> {
    const open = await tx
      .select({ id: tasks.id, key: tasks.key, title: tasks.title, objective: tasks.description, spec: tasks.spec })
      .from(tasks)
      .where(and(eq(tasks.projectId, r.projectId), eq(tasks.kind, 'task'), inArray(tasks.status, [...NOT_STARTED])))
      .orderBy(asc(tasks.createdAt), asc(tasks.key));
    const criteria = await this.criteria(tx, open.map((t) => t.id));
    const input: RevisionInput = {
      adr: { documentId: r.documentId, title: r.title, bodyMd: r.bodyMd },
      feedback: r.feedback,
      approvalId: r.approvalId,
      requestedAt: r.requestedAt,
      tasks: open.map(({ spec, ...t }) => ({ ...t, acceptanceCriteria: criteria.get(t.id) ?? [], ...specText(spec) })),
    };
    return this.planRuns.startAdrRevision(tx, r.projectId, r.documentId, { ...input, ...extra }, actor);
  }

  private async criteria(tx: Tx, taskIds: string[]): Promise<Map<string, string[]>> {
    const byTask = new Map<string, string[]>();
    if (taskIds.length === 0) return byTask;
    const rows = await tx
      .select({ taskId: acceptanceCriteria.taskId, text: acceptanceCriteria.text })
      .from(acceptanceCriteria)
      .where(inArray(acceptanceCriteria.taskId, taskIds))
      .orderBy(asc(acceptanceCriteria.position));
    for (const c of rows) byTask.set(c.taskId, [...(byTask.get(c.taskId) ?? []), c.text]);
    return byTask;
  }

  private async onRevisionCompleting(tx: Tx, run: AgentRunRow, result: AgentRunResult): Promise<{ error?: RunError } | void> {
    if (run.agentKey !== 'tech-lead' || run.purpose !== 'adr_revision') return;
    const input = run.input as unknown as RevisionInput;
    const [old] = await tx.select().from(memoryDocuments).where(eq(memoryDocuments.id, input.adr.documentId)).for('update');
    if (old?.status !== 'active' || !old.projectId) return { error: { class: 'FATAL', code: 'ADR_NOT_ACTIVE', message: 'The ADR being revised is no longer active' } };

    const given = new Set(input.tasks.map((t) => t.id));
    const { value: output, errors } = outputErrors<AdrRevision>('AdrRevision', result.output, (o) => revisionErrors(o, given));
    if (!output || errors.length > 0) {
      const sameRequest = sql`${agentRuns.error}->>'code' = 'ADR_REVISION_INVALID' AND ${agentRuns.input}->>'requestedAt' = ${input.requestedAt}`;
      const attempts = (await this.planRuns.count(tx, `adr_revision:${old.id}`, sameRequest)) + 1;
      if (attempts < this.config.PLAN_MAX_ATTEMPTS) {
        const request: Request = { projectId: old.projectId, documentId: old.id, title: old.title, bodyMd: old.bodyMd, feedback: input.feedback, approvalId: input.approvalId, requestedAt: input.requestedAt };
        await this.start(tx, request, { previousErrors: errors }, PLANNING_ACTOR);
      } else {
        await this.audit.append(tx, { actor: PLANNING_ACTOR, action: 'adr.revision_failed', projectId: old.projectId, subject: { type: 'memory_document', id: old.id }, data: { attempts, errors } });
      }
      return { error: invalidOutput('ADR_REVISION_INVALID', errors) };
    }

    // "Before" is read now, not from the input: it is what the PO compares against when deciding.
    const changed = output.taskChanges.map((c) => c.taskId);
    const current = changed.length ? await tx.select().from(tasks).where(inArray(tasks.id, changed)) : [];
    const criteria = await this.criteria(tx, changed);
    const taskChanges: TaskChange[] = output.taskChanges.map((c) => {
      const t = current.find((x) => x.id === c.taskId)!;
      return { ...c, key: t.key, before: { title: t.title, objective: t.description, acceptanceCriteria: criteria.get(t.id) ?? [], ...specText(t.spec) } };
    });

    const doc = await this.memory.createDocument(
      {
        scope: 'project', projectId: old.projectId, kind: 'adr', title: `ADR: ${output.adr.title}`, bodyMd: renderAdr(output.adr),
        source: { type: 'agent_run', runId: run.id, revisionOf: old.id }, status: 'proposed',
      },
      PLANNING_ACTOR,
      tx,
    );
    const details: RevisionDetails = { supersedesDocumentId: old.id, approvalId: input.approvalId, runId: run.id, feedback: input.feedback, adr: output.adr, taskChanges };
    const approval = await this.approvals.request(tx, {
      projectId: old.projectId, kind: 'architecture', subjectType: 'memory_document', subjectId: doc.id, summary: `ADR: ${output.adr.title}`,
      details: { revision: details }, requestedBy: { type: 'agent', agent: `${run.agentKey}@${run.agentVersion}`, runId: run.id },
    });
    await tx.update(memoryDocuments).set({ approvalId: approval.id }).where(eq(memoryDocuments.id, doc.id));
    await this.audit.append(tx, {
      actor: PLANNING_ACTOR, action: 'adr.revision_proposed', projectId: old.projectId, subject: { type: 'memory_document', id: old.id },
      data: { runId: run.id, documentId: doc.id, approvalId: approval.id, tasks: changed },
    });
  }

  private async onRevisionDecided(tx: Tx, approval: ApprovalRow): Promise<void> {
    const revision = revisionOf(approval);
    if (!revision || approval.kind !== 'architecture') return;
    if (approval.status === 'rejected') {
      await this.memory.setStatus(approval.subjectId, 'archived', PLANNING_ACTOR, tx);
      return;
    }
    if (approval.status !== 'approved') return;

    await this.memory.setStatus(revision.supersedesDocumentId, 'superseded', PLANNING_ACTOR, tx);
    await tx.update(memoryDocuments).set({ supersedesId: revision.supersedesDocumentId }).where(eq(memoryDocuments.id, approval.subjectId));
    await this.memory.setStatus(approval.subjectId, 'active', PLANNING_ACTOR, tx);

    const applied: string[] = [];
    const skipped: Array<{ taskId: string; status: string }> = [];
    for (const change of revision.taskChanges) {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, change.taskId)).for('update');
      if (!task || !(NOT_STARTED as readonly string[]).includes(task.status)) {
        skipped.push({ taskId: change.taskId, status: task?.status ?? 'missing' });
        continue;
      }
      await tx
        .update(tasks)
        .set({
          title: change.title, description: change.objective, version: task.version + 1, updatedAt: new Date(),
          spec: { ...task.spec, objective: change.objective, likelyPaths: change.likelyPaths, testExpectations: change.testExpectations },
        })
        .where(eq(tasks.id, task.id));
      await tx.delete(acceptanceCriteria).where(eq(acceptanceCriteria.taskId, task.id));
      await tx.insert(acceptanceCriteria).values(change.acceptanceCriteria.map((text, position) => ({ id: newId(), taskId: task.id, ref: `AC-${position + 1}`, text, position })));
      await this.audit.append(tx, {
        actor: PLANNING_ACTOR, action: 'task.amended', projectId: task.projectId, subject: { type: 'task', id: task.id },
        data: {
          approvalId: approval.id, reason: change.reason, before: change.before,
          after: { title: change.title, objective: change.objective, acceptanceCriteria: change.acceptanceCriteria, likelyPaths: change.likelyPaths, testExpectations: change.testExpectations },
        },
      });
      applied.push(task.id);
    }
    await this.audit.append(tx, {
      actor: PLANNING_ACTOR, action: 'adr.revised', projectId: approval.projectId, subject: { type: 'memory_document', id: approval.subjectId },
      data: { approvalId: approval.id, supersededDocumentId: revision.supersedesDocumentId, applied, skipped },
    });
  }
}
