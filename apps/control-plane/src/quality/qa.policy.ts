import { approvedArchitectureDecisions, productOwnerNotes } from '../tasks/po-notes.js';
import { type AgentRunResult, assertContract, type BugReproductionReport, ContractViolationError, type QAReport } from '@aether/contracts';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { ProblemException } from '../common/problem.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import {
  acceptanceCriteria, type AgentRunRow, agentRuns, bugReports, projects, pullRequests, type PullRequestRow, qaReports, repositories, type TaskRow, tasks,
  testRuns, workspaces,
} from '../database/schema.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { countRuns, UNFINISHED_RUN } from '../planning/plan-runs.service.js';
import { RunsService } from '../runs/runs.service.js';
import { type RunError, WorkflowHooks } from '../workflow/policy-hooks.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import { insertQaReport } from './qa.repo.js';
import { QUALITY_ACTOR } from './review.policy.js';

const PURPOSE = 'qa';
const QA_AGENT = 'qa-engineer';
const REPRODUCER = 'bug-reproducer';
const REPRODUCTION = 'reproduction';
/** Outbox effects for work decided inside a transaction (IN-93): reproduce a failure, then send it back (IN-97). */
export const REPRODUCE_EFFECT = 'quality.reproduce';
export const QA_FAILED_EFFECT = 'quality.qa_failed';
const QA_STATUSES: readonly string[] = ['REVIEW_APPROVED', 'QA_IN_PROGRESS'];
const MESSAGE_MAX = 4000;
const clip = (m: string) => m.slice(0, MESSAGE_MAX);
const blocked = (code: string, message: string): { error: RunError } => ({ error: { class: 'AGENT_BLOCKED', code, message: clip(message) } });

type Ws = { id: string; branch: string };

/**
 * M5b QA Engineer runs (IN-95, IN-96; doc 05 §5.8; doc 12 T12–T14):
 * - T8's runs.qa effect creates one run per task and PR head; T12 when it is claimed;
 * - on success the QAReport is checked against the signed test runs this run produced, recorded, and moves the task:
 *   PASSED → T13, FAILED → T14 (then IN-97's scripted reproduction); a report of a head the PR no longer has is stale;
 * - any other final outcome blocks the task.
 */
/** IN-160: the executor's built-in check of a committed file; its record's argv is [file-check, path, --contains, text]. */
export const FILE_CHECK = 'file-check';
/** IN-160: what a re-run of a file-check needs; it has no profile command to re-run. */
function fileCheckOf(suite: string, argv: string[] | null): { fileCheck?: { path: string; contains: string } } {
  if (suite !== FILE_CHECK || argv?.length !== 4 || argv[2] !== '--contains') return {};
  return { fileCheck: { path: argv[1]!, contains: argv[3]! } };
}

/** IN-155: the most of a PR description an agent's input carries. */
export const PR_BODY_MAX = 30_000;

@Injectable()
export class QaPolicy implements OnModuleInit {
  private readonly logger = new Logger(QaPolicy.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly hooks: WorkflowHooks,
    private readonly runs: RunsService,
    private readonly workflow: WorkflowService,
    private readonly outbox: OutboxService,
  ) {}

  onModuleInit(): void {
    this.hooks.onEffect('runs.qa', async (p) => { await this.startQa(String(p.taskId)); });
    this.hooks.onEffect(REPRODUCE_EFFECT, async (p) => { await this.startReproduction(String(p.qaReportId)); });
    this.hooks.onEffect(QA_FAILED_EFFECT, (p) => this.returnToDeveloper(String(p.taskId)));
    // Final review I2: a task restored into QA (T22) has no live QA run; ask for one after the commit.
    this.hooks.onTaskTransitioned(async (tx, task, from) => {
      if (from === 'BLOCKED' && QA_STATUSES.includes(task.status)) {
        await this.outbox.enqueue(tx, { type: 'runs.qa', destination: 'workflow:runs.qa', payload: { taskId: task.id } });
      }
    });
    this.hooks.onRunClaimed((tx, run) => this.onClaimed(tx, run));
    this.hooks.onRunCompleting((tx, run, result) => this.onCompleting(tx, run, result));
    this.hooks.onRunCompleted((tx, run) => this.onCompleted(tx, run));
  }

  /** The QA run for the PR's current head, unless one is running or a QA report of that head exists. */
  async startQa(taskId: string): Promise<AgentRunRow | null> {
    return this.db.transaction(async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update');
      if (!task || !QA_STATUSES.includes(task.status)) return null;
      const [pr] = await tx.select().from(pullRequests).where(eq(pullRequests.taskId, taskId)).orderBy(desc(pullRequests.createdAt)).limit(1);
      if (pr?.state !== 'open') return null;
      // Final review C1: a run still going on an older head does not count; this head needs its own.
      const [running] = await tx
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(and(
          eq(agentRuns.taskId, taskId), eq(agentRuns.purpose, PURPOSE), inArray(agentRuns.status, [...UNFINISHED_RUN]),
          sql`${agentRuns.input}->'pullRequest'->>'headSha' = ${pr.headSha}`,
        ))
        .limit(1);
      if (running) return null;
      const [done] = await tx
        .select({ id: qaReports.id })
        .from(qaReports)
        .where(and(eq(qaReports.taskId, taskId), eq(qaReports.headSha, pr.headSha), eq(qaReports.stale, false)))
        .limit(1);
      if (done) return null;
      const ws = await this.workspaceOf(tx, taskId);
      if (!ws) {
        // Final review I4: say so instead of waiting forever.
        this.logger.warn(`task ${taskId}: no usable write workspace for QA; blocking`);
        await this.workflow.transition({ taskId, to: 'BLOCKED', actor: QUALITY_ACTOR, expectedVersion: task.version, reason: 'QA_NO_WORKSPACE: the task has no usable write workspace' }, tx);
        return null;
      }
      // Final review I2: one key per attempt, so a run that failed on this head does not stand in for a new one.
      const n = await countRuns(tx, `${PURPOSE}:${taskId}:${pr.headSha}`);
      return this.runs.createForWorkflow(
        tx,
        { agentKey: QA_AGENT, purpose: PURPOSE, projectId: task.projectId, taskId, idempotencyKey: `${PURPOSE}:${taskId}:${pr.headSha}:${n + 1}`, input: await this.input(tx, task, pr, ws) },
        QUALITY_ACTOR,
      );
    });
  }

  /**
   * IN-97 (M5 AC 4): a scripted, LLM-free run re-runs each bug's failing suite fresh at the bug's head. One run per
   * QA report; nothing while the task has left QA_FAILED.
   */
  async startReproduction(qaReportId: string): Promise<AgentRunRow | null> {
    return this.db.transaction(async (tx) => {
      const [report] = await tx.select().from(qaReports).where(eq(qaReports.id, qaReportId));
      if (!report) return null;
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, report.taskId)).for('update');
      if (task?.status !== 'QA_FAILED') return null;
      const ws = await this.workspaceOf(tx, task.id);
      const bugs = await tx
        .select({ bugId: bugReports.id, suite: testRuns.suite, argv: testRuns.argv })
        .from(bugReports)
        .innerJoin(testRuns, eq(testRuns.id, bugReports.testRunId))
        .where(eq(bugReports.qaReportId, qaReportId));
      if (!ws || !bugs.length) {
        // Nothing to re-run: the bugs still go back to the developer.
        await this.outbox.enqueue(tx, { type: QA_FAILED_EFFECT, destination: `workflow:${QA_FAILED_EFFECT}`, payload: { taskId: task.id } });
        return null;
      }
      const run = await this.runs.createForWorkflow(
        tx,
        {
          agentKey: REPRODUCER, purpose: REPRODUCTION, projectId: task.projectId, taskId: task.id, idempotencyKey: `reproduce:${qaReportId}`,
          input: { qaReportId, workspace: { id: ws.id }, bugs: bugs.map(({ argv, ...b }) => ({ ...b, headSha: report.headSha, ...fileCheckOf(b.suite, argv) })) },
        },
        QUALITY_ACTOR,
      );
      // Final review I3: a disabled reproducer creates no run; the bugs still go back to the developer.
      if (!run) await this.outbox.enqueue(tx, { type: QA_FAILED_EFFECT, destination: `workflow:${QA_FAILED_EFFECT}`, payload: { taskId: task.id } });
      return run;
    });
  }

  /** IN-98 (doc 12 T15): the bugs go back to the developer; the state machine escalates at MAX_CYCLES. */
  async returnToDeveloper(taskId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update');
      if (task?.status !== 'QA_FAILED') return; // a replayed effect, or someone already moved it
      await this.workflow.transition({ taskId, to: 'IN_PROGRESS', actor: QUALITY_ACTOR, expectedVersion: task.version, reason: 'QA failed' }, tx);
    });
  }

  /** The reproducer's result: each bug is reproduced when its signed re-run, on its head and suite, failed again. */
  private async onReproduced(tx: Tx, run: AgentRunRow, result: AgentRunResult): Promise<{ error?: RunError } | void> {
    let out: BugReproductionReport;
    try {
      assertContract('BugReproductionReport', result.output);
      out = result.output as unknown as BugReproductionReport;
    } catch (e) {
      if (e instanceof ContractViolationError) return { error: { class: 'OUTPUT_SCHEMA_VIOLATION', code: 'REPORT_INVALID', message: clip(e.message) } };
      throw e;
    }
    const input = run.input as { qaReportId?: string; workspace?: { id?: string }; bugs?: { bugId: string; suite: string; headSha: string }[] };
    const wanted = new Map((input.bugs ?? []).map((b) => [b.bugId, b]));
    const evidence = await tx.select().from(testRuns).where(and(eq(testRuns.runId, run.id), eq(testRuns.workspaceId, input.workspace?.id ?? '')));
    for (const r of out.results) {
      const bug = wanted.get(r.bugId);
      if (!bug) continue;
      const tr = evidence.find((e) => e.id === r.testRunId && e.headSha === bug.headSha && e.suite === bug.suite);
      await tx
        .update(bugReports)
        // Final review I1: a re-run on a modified worktree proves nothing about the pushed code.
        .set({ reproductionRunId: run.id, reproductionTestRunId: tr?.id ?? null, reproduced: !!tr && !tr.dirty && !tr.scriptsChanged && (tr.exitCode !== 0 || tr.timedOut) })
        .where(and(eq(bugReports.id, r.bugId), eq(bugReports.qaReportId, input.qaReportId ?? '')));
    }
    await this.outbox.enqueue(tx, { type: QA_FAILED_EFFECT, destination: `workflow:${QA_FAILED_EFFECT}`, payload: { taskId: run.taskId } });
  }

  private async workspaceOf(tx: Tx, taskId: string): Promise<Ws | undefined> {
    const [ws] = await tx
      .select({ id: workspaces.id, branch: workspaces.branch })
      .from(workspaces)
      .where(and(eq(workspaces.taskId, taskId), eq(workspaces.mode, 'write'), inArray(workspaces.status, ['READY', 'IN_USE'])))
      .limit(1);
    return ws;
  }

  private async input(tx: Tx, task: TaskRow, pr: PullRequestRow, ws: Ws): Promise<Record<string, unknown>> {
    const [repo] = await tx
      .select({ fullName: repositories.fullName, defaultBranch: repositories.defaultBranch, profile: repositories.executionProfile })
      .from(repositories)
      .where(eq(repositories.id, pr.repositoryId));
    const [project] = await tx.select({ name: projects.name, key: projects.key }).from(projects).where(eq(projects.id, task.projectId));
    const suites = Object.keys((repo!.profile as { suites?: Record<string, unknown> }).suites ?? {}).sort();
    const criteria = await tx
      .select({ id: acceptanceCriteria.id, ref: acceptanceCriteria.ref, text: acceptanceCriteria.text })
      .from(acceptanceCriteria)
      .where(eq(acceptanceCriteria.taskId, task.id))
      .orderBy(asc(acceptanceCriteria.position));
    // Doc 06: on a fix iteration, the original bug reports are re-validated first.
    const [failed] = await tx
      .select({ id: qaReports.id })
      .from(qaReports)
      .where(and(eq(qaReports.taskId, task.id), eq(qaReports.verdict, 'FAILED')))
      .orderBy(desc(qaReports.createdAt))
      .limit(1);
    const previousBugs = failed
      ? (await tx.select({ title: bugReports.title, severity: bugReports.severity, body: bugReports.body }).from(bugReports).where(eq(bugReports.qaReportId, failed.id)))
        .map((b) => ({ title: b.title, severity: b.severity, stepsToReproduce: b.body.stepsToReproduce, expected: b.body.expected, actual: b.body.actual }))
      : [];
    return {
      context: {
        project: { name: project!.name, key: project!.key },
        task: { key: task.key, title: task.title },
        repository: { full_name: repo!.fullName },
        pr: { number: pr.number, head_sha: pr.headSha },
      },
      taskId: task.id,
      title: task.title,
      description: task.description ?? '',
      // IN-155: what the PR's description says (the platform writes it), for criteria about the PR itself.
      pullRequest: { id: pr.id, number: pr.number, headSha: pr.headSha, ...(pr.body ? { body: pr.body.slice(0, PR_BODY_MAX) } : {}) },
      criteria,
      workspace: { id: ws.id, branch: ws.branch, baseRef: repo!.defaultBranch, suites },
      ...(previousBugs.length ? { previousBugs } : {}),
      // IN-144: the Product Owner's decisions on the task (an unblock that sends it back to QA, say).
      productOwnerNotes: await productOwnerNotes(tx, task.id),
      // IN-145: the ADRs the PO approved (a criterion such as "links the approval of ADR-001" is checked against them).
      approvedArchitectureDecisions: await approvedArchitectureDecisions(tx, task.projectId),
    };
  }

  private async onClaimed(tx: Tx, run: AgentRunRow): Promise<void> {
    if (run.purpose !== PURPOSE || !run.taskId) return;
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, run.taskId)).for('update');
    if (task?.status !== 'REVIEW_APPROVED' || !(await this.onCurrentHead(tx, run))) return; // final review C1
    await this.workflow.transition({ taskId: task.id, to: 'QA_IN_PROGRESS', actor: QUALITY_ACTOR, expectedVersion: task.version, reason: `QA run ${run.id} claimed` }, tx);
  }

  private async onCompleting(tx: Tx, run: AgentRunRow, result: AgentRunResult): Promise<{ error?: RunError } | void> {
    if (run.purpose === REPRODUCTION && run.taskId) return this.onReproduced(tx, run, result);
    if (run.purpose !== PURPOSE || !run.taskId) return;
    let report: QAReport;
    try {
      assertContract('QAReport', result.output);
      report = result.output as unknown as QAReport;
    } catch (e) {
      if (e instanceof ContractViolationError) return { error: { class: 'OUTPUT_SCHEMA_VIOLATION', code: 'REPORT_INVALID', message: clip(e.message) } };
      throw e;
    }
    const input = run.input as { pullRequest?: { id?: string; headSha?: string }; workspace?: { id?: string } };
    const pinned = input.pullRequest;
    if (!pinned?.id || report.pullRequestId !== pinned.id || report.headSha !== pinned.headSha) {
      return blocked('QA_HEAD_MISMATCH', `the report is of ${report.pullRequestId}@${report.headSha}, the run was for ${pinned?.id}@${pinned?.headSha}`);
    }
    if (report.verdict === 'PASSED' && report.bugReports.length) return blocked('QA_INCONSISTENT', `PASSED with ${report.bugReports.length} bug report(s)`);
    // IN-145: no bug, but criteria QA could not verify: a decision for the PO, not a QA failure the developer can fix.
    const unverified = report.scenarios.filter((sc) => sc.status === 'blocked').map((sc) => sc.name);
    if (report.verdict === 'FAILED' && !report.bugReports.length && unverified.length) {
      return blocked('QA_NEEDS_DECISION', `QA could not verify: ${unverified.join('; ')}. Decide in an unblock note how each is met (QA sees the note), or change the criterion.`);
    }
    // Evidence (doc 05 §5.8, never fabricated): the signed test runs this run produced in the task's workspace on the head.
    const evidence = await this.evidenceOf(tx, run.id, input.workspace?.id, report.headSha);
    for (const b of report.bugReports) {
      const tr = evidence.get(b.testRunId);
      // Final review I1: QA must not change code, so a failure on a modified worktree is not a bug of the PR.
      if (!tr || (tr.exitCode === 0 && !tr.timedOut) || tr.dirty || tr.scriptsChanged) {
        return blocked('QA_EVIDENCE_INVALID', `bug "${b.title}" cites ${b.testRunId}, which is not a failing test run of this QA run on ${report.headSha}`);
      }
    }
    const criteria = await tx.select({ id: acceptanceCriteria.id }).from(acceptanceCriteria).where(eq(acceptanceCriteria.taskId, run.taskId));
    const verifiedRun = (id: string) => {
      const tr = evidence.get(id);
      // IN-148: a notApplicable run ran no command, so it shows nothing about a criterion.
      const notApplicable = (tr?.record as { notApplicable?: unknown } | undefined)?.notApplicable === true;
      return !!tr && tr.exitCode === 0 && !tr.timedOut && !tr.dirty && !tr.scriptsChanged && !notApplicable;
    };
    const allCriteriaVerified = criteria.every((c) => report.scenarios.some((s) => s.criterionId === c.id && s.status === 'pass' && verifiedRun(s.testRunId)));
    const [pr] = await tx.select().from(pullRequests).where(eq(pullRequests.id, pinned.id)).for('update');
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, run.taskId)).for('update');
    const stale = !pr || pr.state !== 'open' || pr.headSha !== report.headSha || !task || !QA_STATUSES.includes(task.status);
    const { id: qaReportId } = await insertQaReport(tx, {
      taskId: run.taskId, pullRequestId: pinned.id, runId: run.id, headSha: report.headSha, verdict: report.verdict,
      report: report as unknown as Record<string, unknown>, stale, allCriteriaVerified,
      bugs: report.bugReports.map((b) => ({ title: b.title, severity: b.severity, body: b as unknown as Record<string, unknown>, testRunId: b.testRunId })),
    });
    if (stale) {
      this.logger.log(`QA run ${run.id}: the pull request or task moved past ${report.headSha.slice(0, 7)}; the report is stale`);
      // Final review C1: if the task is waiting for QA on the new head, make sure it gets it.
      if (task && QA_STATUSES.includes(task.status)) {
        await this.outbox.enqueue(tx, { type: 'runs.qa', destination: 'workflow:runs.qa', payload: { taskId: run.taskId } });
      }
      return;
    }
    try {
      let current = task;
      if (current.status === 'REVIEW_APPROVED') {
        current = (await this.workflow.transition({ taskId: current.id, to: 'QA_IN_PROGRESS', actor: QUALITY_ACTOR, expectedVersion: current.version, reason: `QA run ${run.id}` }, tx)).task;
      }
      const to = report.verdict === 'PASSED' ? 'QA_PASSED' : 'QA_FAILED';
      await this.workflow.transition({ taskId: current.id, to, actor: QUALITY_ACTOR, expectedVersion: current.version, reason: `QA report ${qaReportId}` }, tx);
    } catch (e) {
      // Thrown, not returned (IN-93): the savepoint drops the report with the refused move.
      if (e instanceof ProblemException && e.getStatus() < 500) {
        throw new ProblemException(409, 'QA_REFUSED', 'The QA report cannot move the task', clip(e.detail ?? e.message), { runErrorClass: 'AGENT_BLOCKED' });
      }
      throw e;
    }
    if (report.verdict === 'FAILED') {
      await this.outbox.enqueue(tx, { type: REPRODUCE_EFFECT, destination: `workflow:${REPRODUCE_EFFECT}`, payload: { qaReportId } });
    }
  }

  /** Whether the run is about the head its pull request has now. */
  private async onCurrentHead(tx: Tx, run: AgentRunRow): Promise<boolean> {
    const pinned = (run.input as { pullRequest?: { id?: string; headSha?: string } }).pullRequest;
    if (!pinned?.id) return false;
    const [pr] = await tx.select({ headSha: pullRequests.headSha, state: pullRequests.state }).from(pullRequests).where(eq(pullRequests.id, pinned.id));
    return pr?.state === 'open' && pr.headSha === pinned.headSha;
  }

  private async evidenceOf(tx: Tx, runId: string, workspaceId: string | undefined, headSha: string) {
    if (!workspaceId) return new Map<string, typeof testRuns.$inferSelect>();
    const rows = await tx
      .select()
      .from(testRuns)
      .where(and(eq(testRuns.runId, runId), eq(testRuns.workspaceId, workspaceId), eq(testRuns.headSha, headSha)));
    return new Map(rows.map((r) => [r.id, r]));
  }

  private async onCompleted(tx: Tx, run: AgentRunRow): Promise<void> {
    if (run.purpose === REPRODUCTION && run.taskId && run.status !== 'SUCCEEDED') {
      // A reproduction that did not run must not strand the developer (IN-97): `reproduced` stays NULL.
      await this.outbox.enqueue(tx, { type: QA_FAILED_EFFECT, destination: `workflow:${QA_FAILED_EFFECT}`, payload: { taskId: run.taskId } });
      return;
    }
    if (run.purpose !== PURPOSE || !run.taskId || run.status === 'SUCCEEDED') return;
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, run.taskId)).for('update');
    if (!task || !QA_STATUSES.includes(task.status)) return;
    // Final review C1: a failure on an older head says nothing about the task's current one; QA it again.
    if (!(await this.onCurrentHead(tx, run))) {
      await this.outbox.enqueue(tx, { type: 'runs.qa', destination: 'workflow:runs.qa', payload: { taskId: task.id } });
      return;
    }
    const code = (run.error as { code?: string } | null)?.code ?? 'UNKNOWN';
    this.logger.warn(`QA run ${run.id} ended ${run.status} (${code}): blocking task ${task.id}`);
    await this.workflow.transition({ taskId: task.id, to: 'BLOCKED', actor: QUALITY_ACTOR, expectedVersion: task.version, reason: `QA run ${run.status}: ${code}` }, tx);
  }
}
