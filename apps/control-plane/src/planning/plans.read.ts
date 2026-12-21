import type { ProjectPlan } from '@aether/contracts';
import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { DB, type Db } from '../database/database.module.js';
import { problems } from '../common/problem.js';
import { agentRuns, approvals, auditEvents, projectPlans, projects, tasks } from '../database/schema.js';
import { countRuns, keyPrefix, storiesInOrder, UNFINISHED_RUN } from './plan-runs.service.js';

export type ArchitectureState = 'none' | 'running' | 'awaiting_adrs' | 'accepted' | 'failed';
export interface PlanSummary {
  id: string;
  requirementDocumentId: string;
  status: string;
  approvalId: string | null;
  createdAt: Date;
  epics: number;
  stories: number;
  storiesBrokenDown: number;
  architecture: ArchitectureState;
  tlRunning: boolean;
  pendingAdrs: number;
  lastFailure: { action: 'architecture.failed' | 'breakdown.failed'; at: Date; storyId?: string } | null;
  /** True exactly when POST …/plans/{id}/resume would not answer 409 (TlRecoveryService.resume, IN-38). */
  canResume: boolean;
}

/** `GET /projects/{id}/plans`: each plan's progress through architecture and breakdown (IN-43). */
@Injectable()
export class PlansReadService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async listPlans(projectId: string): Promise<PlanSummary[]> {
    const [project] = await this.db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId));
    if (!project) throw problems.notFound('Project');
    const rows = await this.db.select().from(projectPlans).where(eq(projectPlans.projectId, projectId)).orderBy(desc(projectPlans.createdAt));
    return Promise.all(rows.map((plan) => this.summarise(plan)));
  }

  private async summarise(plan: typeof projectPlans.$inferSelect): Promise<PlanSummary> {
    const doc = plan.plan as ProjectPlan;
    const stories = storiesInOrder(doc);
    const storyIds = stories.map((s) => plan.taskMap[s.ref]).filter((id): id is string => id !== undefined);
    const unfinished = sql`${inArray(agentRuns.status, [...UNFINISHED_RUN])}`;
    const archRunning = (await countRuns(this.db, `architecture:${plan.id}`, unfinished)) > 0;
    let tlRunning = archRunning;
    for (const id of storyIds) if (!tlRunning) tlRunning = (await countRuns(this.db, `breakdown:${id}`, unfinished)) > 0;

    const [{ pending }] = (await this.db
      .select({ pending: sql<number>`count(*)::int` })
      .from(approvals)
      .where(and(eq(approvals.kind, 'architecture'), eq(approvals.status, 'pending'), sql`${approvals.details}->>'planId' = ${plan.id}`))) as [{ pending: number }];
    const [latestArch] = await this.db.select({ status: agentRuns.status }).from(agentRuns).where(keyPrefix(`architecture:${plan.id}`)).orderBy(desc(agentRuns.queuedAt)).limit(1);

    const broken = storyIds.length
      ? await this.db
          .select({ parentId: tasks.parentId })
          .from(tasks)
          .where(and(inArray(tasks.parentId, storyIds), eq(tasks.kind, 'task')))
          .groupBy(tasks.parentId)
      : [];

    const architecture: ArchitectureState =
      plan.status !== 'approved' || !latestArch ? 'none'
      : archRunning ? 'running'
      : pending > 0 ? 'awaiting_adrs'
      : latestArch.status === 'SUCCEEDED' ? 'accepted'
      : 'failed';

    return {
      id: plan.id,
      requirementDocumentId: plan.requirementDocumentId,
      status: plan.status,
      approvalId: plan.approvalId,
      createdAt: plan.createdAt,
      epics: doc.epics.length,
      stories: stories.length,
      storiesBrokenDown: broken.length,
      architecture,
      tlRunning,
      pendingAdrs: pending,
      lastFailure: await this.lastFailure(plan.id, storyIds),
      canResume: plan.status === 'approved' && !tlRunning && pending === 0 && (latestArch?.status !== 'SUCCEEDED' || broken.length < storyIds.length),
    };
  }

  /** The newest architecture/breakdown failure of the plan, unless the plan was resumed after it. */
  private async lastFailure(planId: string, storyIds: string[]): Promise<PlanSummary['lastFailure']> {
    const subjects = [planId, ...storyIds];
    const [event] = await this.db
      .select({ action: auditEvents.action, at: auditEvents.occurredAt, subjectId: auditEvents.subjectId })
      .from(auditEvents)
      .where(
        and(
          inArray(auditEvents.action, ['architecture.failed', 'breakdown.failed', 'plan.resumed']),
          inArray(auditEvents.subjectId, subjects),
        ),
      )
      .orderBy(desc(auditEvents.seq))
      .limit(1);
    if (!event || event.action === 'plan.resumed') return null;
    return event.action === 'breakdown.failed'
      ? { action: 'breakdown.failed', at: event.at, storyId: event.subjectId! }
      : { action: 'architecture.failed', at: event.at };
  }
}
