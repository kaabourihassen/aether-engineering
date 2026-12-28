import type { ProjectPlan } from '@aether/contracts';
import { Injectable } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import type { DbOrTx, Tx } from '../database/database.module.js';
import { type AgentRunRow, agentRuns, type ProjectPlanRow, projectPlans, projects, tasks } from '../database/schema.js';
import { RunsService } from '../runs/runs.service.js';
import { findCycle } from './plan-validator.js';

export const UNFINISHED_RUN = ['QUEUED', 'CLAIMED', 'RUNNING', 'PAUSED'] as const;

/**
 * Runs of the workflow subject `prefix` (keys are `workflow:<kind>:<subject>:<n>`), reaper retries included: a retry
 * has its own key (`<root>:attempt:<k>`) but keeps the root run of the keyed one (review I4).
 */
export const keyPrefix = (prefix: string) =>
  sql`${agentRuns.rootRunId} IN (SELECT keyed.id FROM agent_runs keyed WHERE keyed.idempotency_key LIKE ${`workflow:${prefix}:%`})`;

export async function countRuns(tx: DbOrTx, prefix: string, extra?: ReturnType<typeof sql>): Promise<number> {
  const [{ n }] = (await tx.select({ n: sql<number>`count(DISTINCT ${agentRuns.rootRunId})::int` }).from(agentRuns).where(and(keyPrefix(prefix), extra))) as [{ n: number }];
  return n;
}

/** The stories of a plan in breakdown order: dependencies first, plan order otherwise (the plan is acyclic, IN-33). */
export function storiesInOrder(plan: ProjectPlan): ProjectPlan['epics'][number]['stories'] {
  const stories = plan.epics.flatMap((e) => e.stories);
  if (findCycle(new Map(stories.map((s) => [s.ref, s.dependsOn])))) return stories;
  const byRef = new Map(stories.map((s) => [s.ref, s]));
  const done = new Set<string>();
  const ordered: typeof stories = [];
  const visit = (s: (typeof stories)[number]) => {
    if (done.has(s.ref)) return;
    done.add(s.ref);
    for (const d of s.dependsOn) {
      const dep = byRef.get(d);
      if (dep) visit(dep);
    }
    ordered.push(s);
  };
  stories.forEach(visit);
  return ordered;
}

/** Starts the TL runs of an approved plan (doc 05 §4: plan.approved → TL; story → TL breakdown), numbered per subject. */
@Injectable()
export class PlanRunsService {
  constructor(private readonly runs: RunsService) {}

  /** Distinct workflow runs (root runs) of `prefix` with at least one attempt matching `extra`. */
  async count(tx: Tx, prefix: string, extra?: ReturnType<typeof sql>): Promise<number> {
    return countRuns(tx, prefix, extra);
  }

  async unfinished(tx: Tx, prefix: string, excludeRunId?: string): Promise<number> {
    return this.count(tx, prefix, sql`${inArray(agentRuns.status, [...UNFINISHED_RUN])} AND ${agentRuns.id} <> ${excludeRunId ?? '00000000-0000-0000-0000-000000000000'}`);
  }

  private async context(tx: Tx, projectId: string) {
    const [project] = await tx.select({ name: projects.name, key: projects.key }).from(projects).where(eq(projects.id, projectId));
    return { project: { name: project!.name, key: project!.key } };
  }

  /** IN-31: the TL's architecture proposal for an approved plan. */
  async startArchitecture(tx: Tx, plan: ProjectPlanRow, extra: Record<string, unknown>, actor: Actor): Promise<AgentRunRow | null> {
    const body = plan.plan as ProjectPlan;
    const n = await this.count(tx, `architecture:${plan.id}`);
    return this.runs.createForWorkflow(
      tx,
      {
        agentKey: 'tech-lead',
        purpose: 'architecture',
        projectId: plan.projectId,
        idempotencyKey: `architecture:${plan.id}:${n + 1}`,
        input: {
          context: await this.context(tx, plan.projectId),
          planId: plan.id,
          plan: body,
          stories: storiesInOrder(body).map((s) => ({ ref: s.ref, taskId: plan.taskMap[s.ref], title: s.title })),
          ...extra,
        },
      },
      actor,
    );
  }

  async startBreakdown(tx: Tx, plan: ProjectPlanRow, storyRef: string, extra: Record<string, unknown>, actor: Actor): Promise<AgentRunRow | null> {
    const body = plan.plan as ProjectPlan;
    const epic = body.epics.find((e) => e.stories.some((s) => s.ref === storyRef))!;
    const story = epic.stories.find((s) => s.ref === storyRef)!;
    const storyId = plan.taskMap[storyRef]!;
    const n = await this.count(tx, `breakdown:${storyId}`);
    const [storyRow] = await tx.select({ key: tasks.key, title: tasks.title }).from(tasks).where(eq(tasks.id, storyId));
    return this.runs.createForWorkflow(
      tx,
      {
        agentKey: 'tech-lead',
        purpose: 'breakdown',
        projectId: plan.projectId,
        taskId: storyId,
        idempotencyKey: `breakdown:${storyId}:${n + 1}`,
        input: {
          context: { ...(await this.context(tx, plan.projectId)), task: { key: storyRow!.key, title: storyRow!.title } },
          planId: plan.id,
          epic: { ref: epic.ref, title: epic.title, description: epic.description },
          story: { id: storyId, ref: story.ref, title: story.title, userStory: story.userStory, acceptanceCriteria: story.acceptanceCriteria },
          ...extra,
        },
      },
      actor,
    );
  }

  /** IN-128: the TL revises an approved ADR (the input is built by AdrRevisionPolicy). */
  async startAdrRevision(tx: Tx, projectId: string, documentId: string, input: Record<string, unknown>, actor: Actor): Promise<AgentRunRow | null> {
    const n = await this.count(tx, `adr_revision:${documentId}`);
    return this.runs.createForWorkflow(
      tx,
      { agentKey: 'tech-lead', purpose: 'adr_revision', projectId, idempotencyKey: `adr_revision:${documentId}:${n + 1}`, input: { context: await this.context(tx, projectId), ...input } },
      actor,
    );
  }

  /**
   * One breakdown at a time, in story order: starts the first story that has had no breakdown run yet, unless one is
   * still unfinished. Returns the run started, if any.
   */
  async startNextBreakdown(tx: Tx, planId: string, actor: Actor, excludeRunId?: string): Promise<AgentRunRow | null> {
    const [plan] = await tx.select().from(projectPlans).where(eq(projectPlans.id, planId));
    if (plan?.status !== 'approved') return null;
    const stories = storiesInOrder(plan.plan as ProjectPlan);
    for (const s of stories) if ((await this.unfinished(tx, `breakdown:${plan.taskMap[s.ref]}`, excludeRunId)) > 0) return null;
    for (const s of stories) {
      if ((await this.count(tx, `breakdown:${plan.taskMap[s.ref]}`)) === 0) return this.startBreakdown(tx, plan, s.ref, {}, actor);
    }
    return null;
  }
}
