import { assertContract, type AgentRunResult, ContractViolationError } from '@aether/contracts';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { ProblemException, problems } from '../common/problem.js';
import { COMMENT_SEVERITIES } from '../quality/security.repo.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import { approvedArchitectureDecisions, productOwnerNotes } from '../tasks/po-notes.js';
import { acceptanceCriteria, type AgentRunRow, type ApprovalRow, approvals, agentRuns, agents, assignments, projects, bugReports, repositories, reviewFindings, securityFindings, type TaskRow, taskTransitions, tasks, workspaces, auditEvents } from '../database/schema.js';
import { latestQaReport } from '../quality/qa.repo.js';
import { remediationOf } from '../quality/review-comment.js';
import { latestReview } from '../quality/reviews.repo.js';
import { countRuns, UNFINISHED_RUN } from '../planning/plan-runs.service.js';
import { RunsService } from '../runs/runs.service.js';
import { type RunError, WorkflowHooks } from '../workflow/policy-hooks.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import { WorkspacesService } from '../workspaces/workspaces.service.js';

const isReport = (output: unknown): boolean => {
  try {
    assertContract('ImplementationReport', output);
    return true;
  } catch (e) {
    if (e instanceof ContractViolationError) return false;
    throw e;
  }
};

export const DEVELOPMENT_ACTOR: Actor = { type: 'system', component: 'development' };
const PURPOSE = 'implementation';
const ACTIVE_STATUSES = ['ASSIGNED', 'IN_PROGRESS'] as const;
const MESSAGE_MAX = 4000; // RunError.message maxLength
const clip = (m: string) => m.slice(0, MESSAGE_MAX);
/** A 4xx transition refusal as one message, guard reasons included. */
const refusalMessage = (e: ProblemException) =>
  clip([e.detail ?? e.message, ...((e.extra.errors as Array<{ path: string; message: string }> | undefined)?.map((x) => `${x.path}: ${x.message}`) ?? [])].join('\n'));

/**
 * Developer runs (IN-64, doc 05 §4 task.ready → developer, doc 12 T4/T5/T21):
 * - one `implementation` run per task at a time, started when the task is ASSIGNED (or back IN_PROGRESS) and its
 *   write workspace is READY, for the task's author agent;
 * - T4 (ASSIGNED → IN_PROGRESS) when that run is claimed;
 * - on success: the head is refreshed from the executor first (503 while it cannot answer, so the runtime retries);
 *   the report must be a valid ImplementationReport, then T5 is judged on the executor's head and the
 *   signed test runs (IN-63), never on the report's claims; a refused T5 fails the run (IMPLEMENTATION_INCOMPLETE);
 * - any other final outcome blocks the task (T21) with the error code, for the PO to unblock (T22 starts a new run).
 */
@Injectable()
export class DevelopmentPolicy implements OnModuleInit {
  private readonly logger = new Logger(DevelopmentPolicy.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly hooks: WorkflowHooks,
    private readonly runs: RunsService,
    private readonly workflow: WorkflowService,
    private readonly workspaces: WorkspacesService,
  ) {}

  onModuleInit(): void {
    this.hooks.onTaskTransitioned(async (tx, task) => {
      if ((ACTIVE_STATUSES as readonly string[]).includes(task.status)) await this.activate(tx, task.id);
    });
    this.hooks.onWorkspaceReady((tx, taskId) => this.activate(tx, taskId).then(() => undefined));
    this.hooks.onRunClaimed((tx, run) => this.onClaimed(tx, run));
    this.hooks.onBeforeComplete((run, result) => this.beforeComplete(run, result));
    this.hooks.onRunCompleting((tx, run, result) => this.onCompleting(tx, run, result));
    this.hooks.onRunCompleted((tx, run) => this.onCompleted(tx, run));
  }

  /** Starts the task's implementation run when everything it needs is there; otherwise does nothing. */
  async activate(tx: Tx, taskId: string): Promise<AgentRunRow | null> {
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update');
    if (!task || task.kind !== 'task' || !(ACTIVE_STATUSES as readonly string[]).includes(task.status)) return null;
    const [ws] = await tx
      .select()
      .from(workspaces)
      .where(and(eq(workspaces.taskId, taskId), eq(workspaces.mode, 'write'), eq(workspaces.status, 'READY')))
      .limit(1);
    if (!ws) return null;
    const [author] = await tx
      .select({ key: agents.key })
      .from(assignments)
      .innerJoin(agents, eq(agents.id, assignments.agentId))
      .where(and(eq(assignments.taskId, taskId), eq(assignments.role, 'author'), eq(assignments.active, true), eq(agents.roleClass, 'developer')))
      .limit(1);
    if (!author) return null;
    const [unfinished] = await tx
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(eq(agentRuns.taskId, taskId), eq(agentRuns.purpose, PURPOSE), inArray(agentRuns.status, [...UNFINISHED_RUN])))
      .limit(1);
    if (unfinished) return null;
    const n = await countRuns(tx, `${PURPOSE}:${taskId}`);
    return this.runs.createForWorkflow(
      tx,
      { agentKey: author.key, purpose: PURPOSE, projectId: task.projectId, taskId, idempotencyKey: `${PURPOSE}:${taskId}:${n + 1}`, input: await this.input(tx, task, ws) },
      DEVELOPMENT_ACTOR,
    );
  }

  private async input(tx: Tx, task: TaskRow, ws: typeof workspaces.$inferSelect): Promise<Record<string, unknown>> {
    const [repo] = await tx
      .select({ fullName: repositories.fullName, defaultBranch: repositories.defaultBranch, profile: repositories.executionProfile })
      .from(repositories)
      .where(eq(repositories.id, ws.repositoryId));
    const [project] = await tx.select({ name: projects.name, key: projects.key }).from(projects).where(eq(projects.id, task.projectId));
    // The suites T5 needs green (IN-63), so the agent's own verify checks the same set.
    const suites = Object.keys((repo!.profile as { suites?: Record<string, unknown> }).suites ?? {}).sort();
    const criteria = await tx
      .select({ id: acceptanceCriteria.id, ref: acceptanceCriteria.ref, text: acceptanceCriteria.text })
      .from(acceptanceCriteria)
      .where(eq(acceptanceCriteria.taskId, task.id))
      .orderBy(asc(acceptanceCriteria.position));
    return {
      context: {
        project: { name: project!.name, key: project!.key }, // the constitution renders them
        task: { key: task.key, title: task.title },
        repository: { full_name: repo!.fullName },
        workspace: { branch: ws.branch },
      },
      taskId: task.id,
      title: task.title,
      description: task.description ?? '',
      criteria,
      spec: task.spec ?? {},
      workspace: { id: ws.id, branch: ws.branch, baseRef: repo!.defaultBranch, suites },
      // IN-90: the changes a code review asked for, when that is why the developer is back.
      ...(await this.requestedChanges(tx, task.id)),
      // IN-98: the bugs a QA run found, with whether the scripted re-run reproduced them.
      ...(await this.qaBugs(tx, task.id)),
      // IN-137: the Product Owner's decisions on the task (the reasons given when a person moved it).
      productOwnerNotes: await productOwnerNotes(tx, task.id),
      // IN-144: the ADRs the PO approved, so a task gated on one can see the gate is met.
      approvedArchitectureDecisions: await approvedArchitectureDecisions(tx, task.projectId),
      // IN-149: the merge of the default branch left in the worktree when GitHub refused the approved head.
      ...(await this.baseMerge(tx, task.id)),
    };
  }

  private async baseMerge(tx: Tx, taskId: string): Promise<{ baseMerge?: { defaultBranch: string; conflicts: string[]; note: string } }> {
    const [last] = await tx
      .select({ actor: taskTransitions.actor, reason: taskTransitions.reason, toStatus: taskTransitions.toStatus })
      .from(taskTransitions)
      .where(and(eq(taskTransitions.taskId, taskId), eq(taskTransitions.toStatus, 'CHANGES_REQUESTED')))
      .orderBy(desc(taskTransitions.occurredAt))
      .limit(1);
    if ((last?.actor as { component?: string } | undefined)?.component !== 'github-merge') return {};
    const [event] = await tx
      .select({ data: auditEvents.data })
      .from(auditEvents)
      .where(and(eq(auditEvents.action, 'workspace.base_update_conflict'), sql`${auditEvents.data}->>'taskId' = ${taskId}`))
      .orderBy(desc(auditEvents.occurredAt))
      .limit(1);
    const data = (event?.data ?? {}) as { defaultBranch?: string; conflicts?: string[] };
    return { baseMerge: { defaultBranch: data.defaultBranch ?? '', conflicts: data.conflicts ?? [], note: last!.reason ?? '' } };
  }

  private async qaBugs(tx: Tx, taskId: string): Promise<{ bugs?: Record<string, unknown>[] }> {
    const report = await latestQaReport(tx, taskId);
    if (report?.verdict !== 'FAILED') return {};
    const rows = await tx.select().from(bugReports).where(eq(bugReports.qaReportId, report.id));
    return {
      bugs: rows.map((b) => ({
        title: b.title, severity: b.severity, stepsToReproduce: b.body.stepsToReproduce, expected: b.body.expected, actual: b.body.actual,
        suspectedArea: b.body.suspectedArea ?? null, reproduced: b.reproduced,
      })),
    };
  }

  private async requestedChanges(tx: Tx, taskId: string): Promise<{ review?: Record<string, unknown>; securityFindings?: Record<string, unknown>[] }> {
    // IN-139, IN-140: the open findings of the latest reviews travel whatever their outcome: after a merge rejection
    // the PO may ask for any comment to be resolved, and a T9C round sends passing reviews' comments back.
    // IN-142: without the PO's note (a merge rejection or withdrawal) passing reviews send only what a comment round
    // resolves (MEDIUM and above); LOW and NIT comments wait for the PO.
    const rejection = await this.mergeRejection(tx, taskId);
    const all = rejection.mergeRejection !== undefined;
    return { ...(await this.codeChanges(tx, taskId, all)), ...(await this.securityChanges(tx, taskId, all)), ...rejection };
  }

  /** IN-108: the PO's note when the latest merge approval of the task was rejected (T18). */
  private async mergeRejection(tx: Tx, taskId: string): Promise<{ mergeRejection?: { note: string; headSha: string | null } }> {
    const rejected = await latestRejectedMerge(tx, taskId);
    return rejected ? { mergeRejection: { note: rejected.decisionNote ?? '', headSha: rejected.boundSha } } : {};
  }

  /** IN-106: a security BLOCK's open findings, CRITICAL/HIGH first, for the developer to fix. */
  private async securityChanges(tx: Tx, taskId: string, all: boolean): Promise<{ securityFindings?: Record<string, unknown>[] }> {
    const review = await latestReview(tx, taskId, 'security');
    if (!review) return {};
    const severities: readonly ('CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW')[] = all || review.outcome === 'BLOCK' ? ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] : COMMENT_SEVERITIES;
    const rows = await tx
      .select()
      .from(securityFindings)
      .where(and(eq(securityFindings.reviewId, review.id), eq(securityFindings.status, 'open'), inArray(securityFindings.severity, [...severities])));
    const rank = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 } as const;
    rows.sort((a, b) => rank[a.severity] - rank[b.severity]);
    if (rows.length === 0) return {};
    return {
      securityFindings: rows.map((f) => ({
        severity: f.severity, cwe: f.cwe, file: f.file, line: f.line, title: f.title, remediation: remediationOf(f.details), source: f.source,
      })),
    };
  }

  private async codeChanges(tx: Tx, taskId: string, all: boolean): Promise<{ review?: Record<string, unknown> }> {
    const review = await latestReview(tx, taskId, 'code');
    if (!review) return {};
    const every = all || review.outcome === 'CHANGES_REQUESTED';
    const findings = await tx
      .select({
        severity: reviewFindings.severity, category: reviewFindings.category, file: reviewFindings.file, line: reviewFindings.line, title: reviewFindings.title,
        rationale: reviewFindings.rationale, suggestion: reviewFindings.suggestion, blocking: reviewFindings.blocking,
      })
      .from(reviewFindings)
      .where(and(eq(reviewFindings.reviewId, review.id), eq(reviewFindings.status, 'open'), ...(every ? [] : [inArray(reviewFindings.severity, [...COMMENT_SEVERITIES])])));
    if (review.outcome !== 'CHANGES_REQUESTED' && findings.length === 0) return {};
    return { review: { headSha: review.headSha, outcome: review.outcome, summary: review.summary, findings } };
  }

  private async onClaimed(tx: Tx, run: AgentRunRow): Promise<void> {
    if (run.purpose !== PURPOSE || !run.taskId) return;
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, run.taskId)).for('update');
    if (task?.status !== 'ASSIGNED') return;
    await this.workflow.transition({ taskId: task.id, to: 'IN_PROGRESS', actor: DEVELOPMENT_ACTOR, expectedVersion: task.version, reason: `run ${run.id} claimed` }, tx);
  }

  private async beforeComplete(run: AgentRunRow, result: AgentRunResult): Promise<void> {
    if (run.purpose !== PURPOSE || !run.taskId || result.status !== 'succeeded') return;
    if (!isReport(result.output)) return; // fails REPORT_INVALID in the transaction; the head does not matter
    // Without the current head T5 cannot be judged: refuse the completion (503) so the runtime retries it, rather
    // than judging a stale head or failing a run whose work may be done (final review I2).
    if (!(await this.workspaces.refreshHead(run.taskId))) {
      throw problems.upstreamExecutor('the executor could not report the workspace head; send the completion again later');
    }
  }

  private async onCompleting(tx: Tx, run: AgentRunRow, result: AgentRunResult): Promise<{ error?: RunError } | void> {
    if (run.purpose !== PURPOSE || !run.taskId) return;
    try {
      assertContract('ImplementationReport', result.output);
    } catch (e) {
      if (e instanceof ContractViolationError) return { error: { class: 'OUTPUT_SCHEMA_VIOLATION', code: 'REPORT_INVALID', message: clip(e.message) } };
      throw e;
    }
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, run.taskId)).for('update');
    if (!task) return;
    // Final review I3: a change cycle must change the head, or the same head would only meet its own review again.
    const asked = await latestReview(tx, task.id, 'code');
    const head = (result.output as { headSha?: string }).headSha;
    if (asked?.outcome === 'CHANGES_REQUESTED' && asked.headSha === head) {
      return { error: { class: 'AGENT_BLOCKED', code: 'NO_CHANGES_SINCE_REVIEW', message: `the head is still ${head}, the commit the review asked to change` } };
    }
    const rejected = await latestRejectedMerge(tx, task.id);
    if (rejected?.boundSha === head) {
      return { error: { class: 'AGENT_BLOCKED', code: 'NO_CHANGES_SINCE_REVIEW', message: `the head is still ${head}, the commit the PO declined to merge` } };
    }
    const secured = await latestReview(tx, task.id, 'security');
    if (secured?.outcome === 'BLOCK' && secured.headSha === head) {
      return { error: { class: 'AGENT_BLOCKED', code: 'NO_CHANGES_SINCE_REVIEW', message: `the head is still ${head}, the commit the security review blocked` } };
    }
    const failedQa = await latestQaReport(tx, task.id);
    if (failedQa?.verdict === 'FAILED' && failedQa.headSha === head) {
      return { error: { class: 'AGENT_BLOCKED', code: 'NO_CHANGES_SINCE_QA', message: `the head is still ${head}, the commit QA failed` } };
    }
    try {
      await this.workflow.transition(
        { taskId: task.id, to: 'IMPLEMENTATION_COMPLETE', actor: { type: 'agent', agent: run.agentKey, runId: run.id }, expectedVersion: task.version, reason: `run ${run.id}` },
        tx,
      );
    } catch (e) {
      if (e instanceof ProblemException && e.getStatus() < 500) {
        return { error: { class: 'AGENT_BLOCKED', code: 'IMPLEMENTATION_INCOMPLETE', message: refusalMessage(e) } };
      }
      throw e;
    }
  }

  private async onCompleted(tx: Tx, run: AgentRunRow): Promise<void> {
    if (run.purpose !== PURPOSE || !run.taskId || run.status === 'SUCCEEDED') return;
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, run.taskId)).for('update');
    if (!task || !(ACTIVE_STATUSES as readonly string[]).includes(task.status)) return;
    const code = (run.error as { code?: string } | null)?.code ?? 'UNKNOWN';
    this.logger.warn(`implementation run ${run.id} ended ${run.status} (${code}): blocking task ${task.id}`);
    await this.workflow.transition({ taskId: task.id, to: 'BLOCKED', actor: DEVELOPMENT_ACTOR, expectedVersion: task.version, reason: `implementation run ${run.status}: ${code}` }, tx);
  }
}

/** The task's latest merge approval, when the PO rejected it (a later request supersedes the rejection). */
async function latestRejectedMerge(tx: Tx, taskId: string): Promise<ApprovalRow | null> {
  const [latest] = await tx
    .select()
    .from(approvals)
    .where(and(eq(approvals.subjectType, 'task'), eq(approvals.subjectId, taskId), eq(approvals.kind, 'merge')))
    .orderBy(desc(approvals.createdAt))
    .limit(1);
  return latest?.status === 'rejected' ? latest : null;
}
