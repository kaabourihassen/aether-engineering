import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Tx } from '../database/database.module.js';
import { acceptanceCriteria, agentRuns, agents, approvals, assignments, projects, repositories, taskDependencies, type TaskRow, taskTransitions, tasks, users } from '../database/schema.js';
import type { TaskFacts } from './task-state-machine.js';

/**
 * Builds the facts `decide` judges, from the database only: nothing a caller sends is trusted.
 *
 * - `evidence` is always null until M3/M4 bring runs, PRs, reviews and QA reports, so every evidence-gated transition
 *   fails closed (IN-13).
 * - `assignedAuthor` is the key of the task's active `author` assignment (IN-14, M2b), or null.
 * - An approval counts only when it is about this task (subject_type 'task', subject_id = task id), was decided by an
 *   owner, has not expired and has not already authorised a transition (single use, doc 13 §5).
 */
export async function loadFacts(tx: Tx, task: TaskRow, approvalId?: string): Promise<TaskFacts> {
  const [project, criteria, repository, deps, pendingScope, parent, approval, author] = await Promise.all([
    tx.select({ status: projects.status }).from(projects).where(eq(projects.id, task.projectId)).then((r) => r[0]),
    tx.select({ n: sql<number>`count(*)::int` }).from(acceptanceCriteria).where(eq(acceptanceCriteria.taskId, task.id)).then((r) => r[0]?.n ?? 0),
    task.repositoryId
      ? tx.select({ enabled: repositories.enabled }).from(repositories).where(eq(repositories.id, task.repositoryId)).then((r) => r[0] ?? null)
      : Promise.resolve(null),
    tx
      .select({ status: tasks.status })
      .from(tasks)
      .where(inArray(tasks.id, tx.select({ id: taskDependencies.dependsOnId }).from(taskDependencies).where(eq(taskDependencies.taskId, task.id)))),
    tx
      .select({ id: approvals.id })
      .from(approvals)
      .where(and(eq(approvals.subjectType, 'task'), eq(approvals.subjectId, task.id), eq(approvals.kind, 'scope_change'), eq(approvals.status, 'pending')))
      .limit(1),
    task.parentId
      ? tx.select({ planApprovalId: tasks.planApprovalId }).from(tasks).where(eq(tasks.id, task.parentId)).then((r) => r[0] ?? null)
      : Promise.resolve(null),
    approvalId
      ? tx
          .select({ a: approvals, deciderRole: users.role })
          .from(approvals)
          .leftJoin(users, eq(users.id, approvals.decidedBy))
          .where(and(eq(approvals.id, approvalId), eq(approvals.subjectType, 'task'), eq(approvals.subjectId, task.id)))
          .then((r) => r[0] ?? null)
      : Promise.resolve(null),
    tx
      .select({ key: agents.key })
      .from(assignments)
      .innerJoin(agents, eq(agents.id, assignments.agentId))
      .where(and(eq(assignments.taskId, task.id), eq(assignments.role, 'author'), eq(assignments.active, true)))
      .then((r) => r[0]?.key ?? null),
  ]);

  let unusable: string | undefined;
  if (approval) {
    if (approval.a.expiresAt && approval.a.expiresAt.getTime() <= Date.now()) unusable = 'the approval has expired';
    else {
      const used = await tx
        .select({ id: taskTransitions.id })
        .from(taskTransitions)
        .where(sql`${taskTransitions.evidence} @> ${JSON.stringify([{ type: 'approval', id: approval.a.id }])}::jsonb`)
        .limit(1);
      if (used.length) unusable = 'the approval was already used for an earlier transition';
    }
  }

  // IN-35: the project's architecture is undecided while an ADR awaits the PO or a TL architecture run is unfinished.
  const [architecture] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(approvals)
    .where(and(eq(approvals.projectId, task.projectId), eq(approvals.kind, 'architecture'), eq(approvals.status, 'pending')));
  const [revising] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.projectId, task.projectId),
        eq(agentRuns.agentKey, 'tech-lead'),
        eq(agentRuns.purpose, 'architecture'),
        inArray(agentRuns.status, ['QUEUED', 'CLAIMED', 'RUNNING', 'PAUSED']),
      ),
    );

  let parentPlanApproved = false;
  if (parent?.planApprovalId) {
    const [plan] = await tx.select({ status: approvals.status }).from(approvals).where(eq(approvals.id, parent.planApprovalId));
    parentPlanApproved = plan?.status === 'approved';
  }

  return {
    task: {
      kind: task.kind,
      status: task.status,
      statusBeforeBlock: task.statusBeforeBlock,
      blockedReason: task.blockedReason,
      reviewCycles: task.reviewCycles,
      qaCycles: task.qaCycles,
      requiredRole: task.requiredRole,
      createdByPO: task.createdByActor.type === 'human',
    },
    parentPlanApproved,
    criteriaCount: criteria,
    repository,
    dependencyStatuses: deps.map((d) => d.status),
    pendingScopeChange: pendingScope.length > 0,
    pendingArchitecture: (architecture?.n ?? 0) + (revising?.n ?? 0) > 0,
    projectPaused: project?.status !== 'active',
    assignedAuthor: author,
    evidence: null,
    approval: approval
      ? {
          kind: approval.a.kind,
          status: approval.a.status as 'pending' | 'approved' | 'rejected',
          decidedByHuman: approval.a.decidedBy !== null && approval.deciderRole === 'owner',
          ...(unusable ? { unusable } : {}),
        }
      : null,
  };
}
