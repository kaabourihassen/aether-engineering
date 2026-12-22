import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Tx } from '../database/database.module.js';
import { acceptanceCriteria, agentRuns, agents, approvals, assignments, projects, repositories, taskDependencies, type TaskRow, taskTransitions, tasks, testRuns, users, workspaces, pullRequests } from '../database/schema.js';
import type { EvidenceFacts } from './task-state-machine.js';
import type { TaskFacts } from './task-state-machine.js';

/**
 * Builds the facts `decide` judges, from the database only: nothing a caller sends is trusted.
 *
 * - `evidence` (IN-63, M3e) comes from the task's READY/IN_USE write workspace: the head, commits ahead and dirtiness the
 *   executor last reported (`refreshHead`), and whether every suite of the repository's profile has a green, fresh,
 *   clean signed test run on that head. Without such a workspace it is null and evidence-gated transitions fail closed
 *   (IN-13). PR, review, QA and merge evidence arrive with M4/M5.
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
    evidence: await loadEvidence(tx, task.id),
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

/** IN-63: the evidence of the task's write workspace (see `loadFacts`). */
async function loadEvidence(tx: Tx, taskId: string): Promise<EvidenceFacts | null> {
  const [ws] = await tx
    .select({ id: workspaces.id, headSha: workspaces.headSha, ahead: workspaces.commitsAhead, dirty: workspaces.headDirty, profile: repositories.executionProfile })
    .from(workspaces)
    .innerJoin(repositories, eq(repositories.id, workspaces.repositoryId))
    .where(and(eq(workspaces.taskId, taskId), eq(workspaces.mode, 'write'), inArray(workspaces.status, ['READY', 'IN_USE'])))
    .limit(1);
  if (!ws?.headSha) return null;
  const suites = Object.keys(((ws.profile as { suites?: Record<string, unknown> }).suites) ?? {});
  let green = false;
  if (suites.length > 0) {
    const rows = await tx
      .selectDistinct({ suite: testRuns.suite })
      .from(testRuns)
      .where(and(
        eq(testRuns.workspaceId, ws.id), eq(testRuns.headSha, ws.headSha), inArray(testRuns.suite, suites),
        eq(testRuns.exitCode, 0), eq(testRuns.timedOut, false), eq(testRuns.dirty, false), eq(testRuns.scriptsChanged, false), eq(testRuns.freshInstall, true),
      ));
    green = rows.length === suites.length;
  }
  // IN-79: an open pull request of the task whose head is the workspace head.
  const [pr] = await tx
    .select({ id: pullRequests.id })
    .from(pullRequests)
    .where(and(eq(pullRequests.taskId, taskId), eq(pullRequests.state, 'open'), eq(pullRequests.headSha, ws.headSha)))
    .limit(1);
  return {
    headSha: ws.headSha, commitsAhead: ws.ahead, worktreeDirty: ws.dirty, testRunsGreenOnHead: green,
    prExistsOnHead: pr !== undefined, review: null, secVerdict: null, qa: null, merge: null,
  };
}
