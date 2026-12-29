import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import type { Tx } from '../database/database.module.js';
import { acceptanceCriteria, agentRuns, agents, approvals, assignments, projects, repositories, taskDependencies, type TaskRow, taskTransitions, tasks, testRuns, users, workspaces, pullRequests, prCheckSuites, reviewFindings } from '../database/schema.js';
import { bugCount, latestQaReport } from '../quality/qa.repo.js';
import { latestReview } from '../quality/reviews.repo.js';
import { COMMENT_SEVERITIES, latestSecurityReview, openBlockingSecurityFindings, openSecurityFindings } from '../quality/security.repo.js';
import { type EvidenceFacts, REVIEWED } from './task-state-machine.js';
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
        // M5d: T16 only announces a merge approval (into AWAITING_HUMAN_APPROVAL); its decision, T17 or T18, uses it.
        .where(and(
          sql`${taskTransitions.evidence} @> ${JSON.stringify([{ type: 'approval', id: approval.a.id }])}::jsonb`,
          ne(taskTransitions.toStatus, 'AWAITING_HUMAN_APPROVAL'),
        ))
        .limit(1);
      if (used.length) unusable = 'the approval was already used for an earlier transition';
    }
  }

  // IN-35: the project's architecture is undecided while an ADR awaits the PO or a TL architecture (or ADR revision) run is unfinished.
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
        inArray(agentRuns.purpose, ['architecture', 'adr_revision']), // IN-128: a revision of an approved ADR too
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
      commentRounds: task.commentRounds,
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
    mergedPullRequest: (await tx.select({ id: pullRequests.id }).from(pullRequests).where(and(eq(pullRequests.taskId, task.id), eq(pullRequests.state, 'merged'))).limit(1)).length > 0,
    evidence: await loadEvidence(tx, task),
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

/** Statuses whose code under review is the pull request's head (IN-83): a push to the PR makes their evidence stale. */
const ON_PULL_REQUEST: ReadonlySet<string> = new Set(['PR_OPEN', 'IN_REVIEW', ...REVIEWED, 'MERGED']);
export const CI_FAILING = ['failure', 'timed_out', 'cancelled', 'action_required'];

/** IN-63: the evidence of the task's write workspace (see `loadFacts`); IN-83 adds the pull request's head, CI and merge. */
async function loadEvidence(tx: Tx, task: TaskRow): Promise<EvidenceFacts | null> {
  const taskId = task.id;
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
  // IN-79/IN-83: the task's latest open or merged pull request.
  const [pr] = await tx
    .select({ id: pullRequests.id, headSha: pullRequests.headSha, state: pullRequests.state, securitySha: pullRequests.securitySha })
    .from(pullRequests)
    .where(and(eq(pullRequests.taskId, taskId), inArray(pullRequests.state, ['open', 'merged'])))
    .orderBy(desc(pullRequests.createdAt))
    .limit(1);
  // A blocked task is judged as the status it returns to (final review I2).
  const judgedAs = task.status === 'BLOCKED' ? (task.statusBeforeBlock ?? task.status) : task.status;
  const headSha = pr && ON_PULL_REQUEST.has(judgedAs) ? pr.headSha : ws.headSha;
  let ciFailing = false;
  if (pr) {
    const failing = await tx
      .select({ id: prCheckSuites.id })
      .from(prCheckSuites)
      .where(and(eq(prCheckSuites.pullRequestId, pr.id), eq(prCheckSuites.headSha, headSha), inArray(prCheckSuites.conclusion, CI_FAILING)))
      .limit(1);
    ciFailing = failing.length > 0;
  }
  // The task's live merge approval; `mergedSha` is the head GitHub merged (doc 10 §8: "the merged head SHA").
  const [approval] = await tx
    .select({ boundSha: approvals.boundSha, status: approvals.status, decidedBy: approvals.decidedBy, mfa: approvals.mfaVerified, role: users.role })
    .from(approvals)
    .leftJoin(users, eq(users.id, approvals.decidedBy))
    .where(and(eq(approvals.subjectType, 'task'), eq(approvals.subjectId, taskId), eq(approvals.kind, 'merge'), inArray(approvals.status, ['pending', 'approved'])))
    .orderBy(desc(approvals.createdAt))
    .limit(1);
  const merge = approval?.boundSha
    ? {
        mergedSha: pr?.state === 'merged' ? pr.headSha : '',
        approvalBoundSha: approval.boundSha,
        // M5d: decided by the PO with a fresh TOTP code (doc 10 §3); a row written any other way does not count.
        approvedByHuman: approval.status === 'approved' && approval.decidedBy !== null && approval.role === 'owner' && approval.mfa,
      }
    : null;
  // IN-87: the latest code review that is not stale, with its open blocking findings.
  const latest = await latestReview(tx, taskId, 'code');
  let review: EvidenceFacts['review'] = null;
  if (latest) {
    const [reviewer] = await tx.select({ key: agents.key }).from(agents).where(eq(agents.id, latest.reviewerAgentId));
    const [author] = await tx
      .select({ key: agents.key })
      .from(pullRequests)
      .innerJoin(agents, eq(agents.id, pullRequests.authorAgentId))
      .where(eq(pullRequests.id, latest.pullRequestId));
    const [blocking] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(reviewFindings)
      .where(and(eq(reviewFindings.reviewId, latest.id), eq(reviewFindings.blocking, true), eq(reviewFindings.status, 'open')));
    const [open] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(reviewFindings)
      .where(and(eq(reviewFindings.reviewId, latest.id), eq(reviewFindings.status, 'open'), inArray(reviewFindings.severity, [...COMMENT_SEVERITIES])));
    review = {
      outcome: latest.outcome, headSha: latest.headSha, reviewer: reviewer?.key ?? '', author: author?.key ?? '', blockingFindings: blocking?.n ?? 0,
      openFindings: open?.n ?? 0,
    };
  }
  // IN-94: the latest QA report that is not stale.
  const latestQa = await latestQaReport(tx, taskId);
  const qa: EvidenceFacts['qa'] = latestQa
    ? { verdict: latestQa.verdict, headSha: latestQa.headSha, allCriteriaVerified: latestQa.allCriteriaVerified, bugCount: await bugCount(tx, latestQa.id) }
    : null;
  // IN-102, IN-105: whether this head needs a security review, and the security review at this head.
  const sec = await latestSecurityReview(tx, taskId, headSha);
  const security: EvidenceFacts['security'] = {
    required: !!pr && pr.securitySha === headSha,
    verdict: (sec?.outcome as EvidenceFacts['security']['verdict'] | undefined) ?? null,
    headSha: sec?.headSha ?? null,
    blockingFindings: sec ? await openBlockingSecurityFindings(tx, sec.id) : 0,
    openFindings: sec ? await openSecurityFindings(tx, sec.id) : 0,
  };
  return {
    headSha, commitsAhead: ws.ahead, worktreeDirty: ws.dirty, testRunsGreenOnHead: green,
    prExistsOnHead: pr?.state === 'open' && pr.headSha === ws.headSha, ciFailingOnHead: ciFailing,
    review, security, qa, merge,
  };
}
