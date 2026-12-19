import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, lt, or } from 'drizzle-orm';
import { ApprovalsService } from '../approvals/approvals.service.js';
import type { Actor } from '../audit/audit-hash.js';
import { AuditService } from '../audit/audit.service.js';
import { problems } from '../common/problem.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import { type AgentRunRow, agentRuns, projectPlans, projects, type RequirementDocumentRow, requirementDocuments } from '../database/schema.js';
import { RunsService } from '../runs/runs.service.js';
import { retryOnConflict } from '../database/tx-retry.js';
import { countRuns, keyPrefix, UNFINISHED_RUN } from './plan-runs.service.js';
import { extractRequirementRefs } from './plan-validator.js';

export const PLANNING_ACTOR: Actor = { type: 'system', component: 'planning' };

/** Extra input a re-plan carries: why the previous attempt was refused, or what the PO asked for. */
export interface PlanRunExtra {
  previousErrors?: string[];
  feedback?: string;
  previousPlan?: unknown;
}

/** Requirements submission and the PM's plan runs (M2 AC 4, IN-30, IN-34). */
@Injectable()
export class PlanningService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly runs: RunsService,
    private readonly approvals: ApprovalsService,
    private readonly audit: AuditService,
  ) {}

  /** `POST /projects/{id}/requirements/{rev}/submit`: a draft becomes the requirements the PM plans from. */
  async submit(projectId: string, revision: number, actor: Actor): Promise<RequirementDocumentRow & { runId: string }> {
    return retryOnConflict(() => this.db.transaction(async (tx) => {
      const [project] = await tx.select().from(projects).where(eq(projects.id, projectId)).for('update');
      if (!project) throw problems.notFound('Project');
      const [doc] = await tx
        .select()
        .from(requirementDocuments)
        .where(and(eq(requirementDocuments.projectId, projectId), eq(requirementDocuments.revision, revision)))
        .for('update');
      if (!doc) throw problems.notFound('Requirements revision');
      if (doc.status !== 'draft') throw problems.conflict('INVALID_TRANSITION', `Revision ${revision} is ${doc.status}, not draft`);
      const refs = extractRequirementRefs(doc.bodyMd);
      if (refs.length === 0) {
        throw problems.validation([{ path: 'bodyMd', message: 'names no requirement ids: tag each requirement REQ-<n> (IN-30)' }]);
      }

      // IN-34: earlier revisions still being planned are replaced by this one.
      const older = await tx
        .select()
        .from(requirementDocuments)
        .where(and(eq(requirementDocuments.projectId, projectId), eq(requirementDocuments.status, 'submitted'), lt(requirementDocuments.revision, revision)));
      // Lock order (review I2): their PM runs before the documents, as a completing PM run does (run, then document).
      if (older.length > 0) {
        await tx
          .select({ id: agentRuns.id })
          .from(agentRuns)
          .where(and(or(...older.map((o) => keyPrefix(`plan:${o.id}`))), inArray(agentRuns.status, [...UNFINISHED_RUN])))
          .for('update');
      }
      for (const old of older) await this.supersede(tx, old, actor, `revision ${revision} was submitted`);

      const [submitted] = await tx
        .update(requirementDocuments)
        .set({ status: 'submitted', requirementRefs: refs })
        .where(eq(requirementDocuments.id, doc.id))
        .returning();
      const run = await this.startPlanRun(tx, submitted!, {}, actor);
      if (!run) throw problems.conflict('POLICY_DENIED', 'The project-manager agent is disabled: enable it to plan these requirements');
      await this.audit.append(tx, {
        actor, action: 'requirements.submitted', projectId, subject: { type: 'requirement_document', id: doc.id },
        data: { revision, refs, runId: run.id, superseded: older.map((o) => o.revision) },
      });
      return { ...submitted!, runId: run.id };
    }));
  }

  /** The next PM plan run for a submitted document (attempts are numbered per document). Null = PM disabled. */
  async startPlanRun(tx: Tx, doc: RequirementDocumentRow, extra: PlanRunExtra, actor: Actor): Promise<AgentRunRow | null> {
    const [project] = await tx.select({ name: projects.name, key: projects.key }).from(projects).where(eq(projects.id, doc.projectId));
    const n = await countRuns(tx, `plan:${doc.id}`);
    return this.runs.createForWorkflow(
      tx,
      {
        agentKey: 'project-manager',
        purpose: 'plan',
        projectId: doc.projectId,
        idempotencyKey: `plan:${doc.id}:${n + 1}`,
        input: {
          context: { project: { name: project!.name, key: project!.key } },
          requirements: { documentId: doc.id, revision: doc.revision, title: doc.title, bodyMd: doc.bodyMd, refs: doc.requirementRefs },
          ...extra,
        },
      },
      actor,
    );
  }

  /** IN-34: a replaced revision, its pending plan (and approval) and its unfinished PM runs. */
  private async supersede(tx: Tx, doc: RequirementDocumentRow, actor: Actor, reason: string): Promise<void> {
    await tx.update(requirementDocuments).set({ status: 'superseded' }).where(eq(requirementDocuments.id, doc.id));
    const pending = await tx
      .update(projectPlans)
      .set({ status: 'superseded' })
      .where(and(eq(projectPlans.requirementDocumentId, doc.id), eq(projectPlans.status, 'pending')))
      .returning();
    for (const plan of pending) if (plan.approvalId) await this.approvals.supersede(tx, plan.approvalId, actor, reason);
    const unfinished = await tx
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(keyPrefix(`plan:${doc.id}`), inArray(agentRuns.status, [...UNFINISHED_RUN])));
    for (const r of unfinished) await this.runs.cancelForWorkflow(tx, r.id, actor, reason);
    await this.audit.append(tx, {
      actor, action: 'requirements.superseded', projectId: doc.projectId, subject: { type: 'requirement_document', id: doc.id },
      data: { revision: doc.revision, reason, plans: pending.map((p) => p.id), runsCancelled: unfinished.map((r) => r.id) },
    });
  }
}
