import { type AgentRunResult, assertContract, ContractViolationError, type SecurityReport } from '@aether/contracts';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { newId } from '../common/ids.js';
import { ProblemException } from '../common/problem.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import type { Tx } from '../database/database.module.js';
import {
  type AgentRunRow, agents, pullRequests, type PullRequestRow, type ScannerRunRow, scannerRuns, securityFindings, type TaskRow, tasks,
} from '../database/schema.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { countRuns } from '../planning/plan-runs.service.js';
import { RunsService } from '../runs/runs.service.js';
import { type RunError, WorkflowHooks } from '../workflow/policy-hooks.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import { ReviewGate } from './review-gate.js';
import { insertReview } from './reviews.repo.js';
import { securitySensitive } from './security-sensitivity.js';

export const SECURITY_PURPOSE = 'security';
const SECURITY_AGENT = 'security-engineer';
const ACTOR: Actor = { type: 'system', component: 'quality' };
/** The review job's outbox effect (ReviewPolicy's REVIEW_EFFECT): a new head, or a restored task, gets its runs. */
const REVIEW_EFFECT = 'quality.review';
/** ReviewPolicy's POST_EFFECT: the `review-post` job posts a recorded review to GitHub (IN-91, IN-106). */
const POST_EFFECT = 'quality.review_post';
const REVIEWABLE: readonly string[] = ['PR_OPEN', 'IN_REVIEW'];
const RANK = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 } as const;
type Severity = keyof typeof RANK;
const MESSAGE_MAX = 4000;
const clip = (m: string) => m.slice(0, MESSAGE_MAX);
const blocked = (code: string, message: string): { error: RunError } => ({ error: { class: 'AGENT_BLOCKED', code, message: clip(message) } });

interface FindingRow {
  source: 'scanner' | 'manual'; scanner: string | null; scannerRunId: string | null; cwe: string | null; severity: Severity;
  file: string | null; line: number | null; title: string; details: Record<string, unknown>; status: 'open' | 'false_positive';
}

/**
 * M5c Security Engineer runs (IN-103, IN-104; doc 05 §4 pr.opened, §5.9; doc 12 T8, T9):
 * - the review job classifies the PR diff; a sensitive head is recorded on the PR and gets one run (`classify`);
 * - on success the SecurityReport is checked against this run's own signed scans at the head: every required scanner
 *   ran ok, and every scan the report cites is one of them; the findings are the scans' (and the agent's manual
 *   ones), the verdict is the platform's; then the review gate moves the task once both reviews are in;
 * - a failed run on the PR's head blocks the task; one on an older head asks for the new head's runs.
 */
@Injectable()
export class SecurityPolicy implements OnModuleInit {
  private readonly logger = new Logger(SecurityPolicy.name);

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly hooks: WorkflowHooks,
    private readonly runs: RunsService,
    private readonly workflow: WorkflowService,
    private readonly gate: ReviewGate,
    private readonly outbox: OutboxService,
  ) {}

  onModuleInit(): void {
    this.hooks.onRunCompleting((tx, run, result) => this.onCompleting(tx, run, result));
    this.hooks.onRunCompleted((tx, run) => this.onCompleted(tx, run));
  }

  /**
   * IN-103: called by the review job inside its transaction, with the head's diff. `wanted` is false while a security
   * run of this head is going or a security review of it exists. Returns the new run, if any.
   */
  async classify(
    tx: Tx, task: TaskRow, pr: PullRequestRow, diff: string, truncated: boolean, wanted: boolean, base: Record<string, unknown>,
  ): Promise<{ run: AgentRunRow | null; blocked: boolean }> {
    const found = securitySensitive(diff, truncated, task.requiredRole).reasons;
    // Final review I-3: once a head of this PR needed a security review, every later head does, so a finding is not
    // dropped because the next diff no longer touches a sensitive path.
    const reasons = pr.securitySha !== null && !found.length ? ['previously-reviewed'] : found;
    if (!reasons.length) return { run: null, blocked: false };
    await tx.update(pullRequests).set({ securitySha: pr.headSha, securityReasons: reasons }).where(eq(pullRequests.id, pr.id));
    if (!wanted) return { run: null, blocked: false };
    const n = await countRuns(tx, `${SECURITY_PURPOSE}:${task.id}:${pr.headSha}`);
    const run = await this.runs.createForWorkflow(
      tx,
      {
        agentKey: SECURITY_AGENT, purpose: SECURITY_PURPOSE, projectId: task.projectId, taskId: task.id,
        idempotencyKey: `${SECURITY_PURPOSE}:${task.id}:${pr.headSha}:${n + 1}`,
        input: { ...base, diff, diffTruncated: truncated, sensitiveReasons: reasons, requiredScanners: this.config.SECURITY_SCANNERS },
      },
      ACTOR,
    );
    if (run) return { run, blocked: false };
    // Final review I-1: no run (the agent is disabled) would leave the task waiting for a review that never comes.
    this.logger.warn(`task ${task.id}: head ${pr.headSha.slice(0, 7)} needs a security review and no security-engineer run can start`);
    await this.workflow.transition(
      { taskId: task.id, to: 'BLOCKED', actor: ACTOR, expectedVersion: task.version, reason: 'SECURITY_AGENT_UNAVAILABLE: the security-engineer agent is disabled' },
      tx,
    );
    return { run: null, blocked: true };
  }

  private async onCompleting(tx: Tx, run: AgentRunRow, result: AgentRunResult): Promise<{ error?: RunError } | void> {
    if (run.purpose !== SECURITY_PURPOSE || !run.taskId) return;
    let report: SecurityReport;
    try {
      assertContract('SecurityReport', result.output);
      report = result.output as unknown as SecurityReport;
    } catch (e) {
      if (e instanceof ContractViolationError) return { error: { class: 'OUTPUT_SCHEMA_VIOLATION', code: 'REPORT_INVALID', message: clip(e.message) } };
      throw e;
    }
    const input = run.input as { pullRequest?: { id?: string; headSha?: string }; workspace?: { id?: string } };
    const pinned = input.pullRequest;
    if (!pinned?.id || report.headSha !== pinned.headSha || (report.pullRequestId ?? pinned.id) !== pinned.id) {
      return blocked('SECURITY_HEAD_MISMATCH', `the report is of ${report.pullRequestId}@${report.headSha}, the run was for ${pinned?.id}@${pinned?.headSha}`);
    }
    // Doc 05 §5.9: scanner output is evidence; only this run's own signed scans of this head in the task's workspace.
    const evidence = await tx
      .select()
      .from(scannerRuns)
      .where(and(eq(scannerRuns.runId, run.id), eq(scannerRuns.workspaceId, input.workspace?.id ?? run.id), eq(scannerRuns.headSha, report.headSha)))
      .orderBy(desc(scannerRuns.startedAt));
    const latest = new Map<string, ScannerRunRow>();
    for (const s of evidence) if (s.status === 'ok' && !latest.has(s.scanner)) latest.set(s.scanner, s);
    const absent = this.config.SECURITY_SCANNERS.filter((s) => !latest.has(s));
    if (absent.length) {
      return blocked('SECURITY_EVIDENCE_MISSING', `no successful signed ${absent.join(', ')} scan of ${report.headSha.slice(0, 7)} by this run`);
    }
    const ids = new Set(evidence.map((e) => e.id));
    const foreign = report.scannerRuns.find((s) => !ids.has(s.artifactId));
    if (foreign) return blocked('SECURITY_EVIDENCE_INVALID', `the report cites ${foreign.scanner} run ${foreign.artifactId}, which is not one of this run's scans`);

    const rows = this.findings([...latest.values()], report);
    const [repo] = await tx.select({ id: pullRequests.repositoryId }).from(pullRequests).where(eq(pullRequests.id, pinned.id));
    if (repo) await carryTriage(tx, repo.id, rows);
    const open = rows.filter((r) => r.status === 'open');
    const high = open.filter((r) => RANK[r.severity] <= RANK.HIGH).length;
    // Doc 05 §5.9: "A BLOCK or any unresolved CRITICAL/HIGH finding blocks REVIEW_APPROVED"; the verdict is ours.
    const verdict = report.verdict === 'BLOCK' || high > 0 ? 'BLOCK' : open.length || report.verdict === 'PASS_WITH_FINDINGS' ? 'PASS_WITH_FINDINGS' : 'PASS';

    const [pr] = await tx.select().from(pullRequests).where(eq(pullRequests.id, pinned.id)).for('update');
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, run.taskId)).for('update');
    const stale = !pr || pr.state !== 'open' || pr.headSha !== report.headSha || !task || !REVIEWABLE.includes(task.status);
    const [agent] = await tx.select({ id: agents.id }).from(agents).where(eq(agents.key, run.agentKey));
    const reviewId = await insertReview(tx, {
      pullRequestId: pinned.id, runId: run.id, reviewerAgentId: agent!.id, kind: 'security', headSha: report.headSha, outcome: verdict,
      summary: `${verdict}: ${open.length} open finding(s), ${high} critical or high, from ${[...latest.keys()].join(', ')}`,
      report: report as unknown as Record<string, unknown>, stale, findings: [],
    });
    if (rows.length) {
      await tx.insert(securityFindings).values(rows.map((r) => ({ id: newId(), reviewId, repositoryId: pr!.repositoryId, headSha: report.headSha, ...r })));
    }
    if (stale) {
      this.logger.log(`security run ${run.id}: the pull request or task moved past ${report.headSha.slice(0, 7)}; the review is stale`);
      if (task && REVIEWABLE.includes(task.status)) {
        await this.outbox.enqueue(tx, { type: REVIEW_EFFECT, destination: `workflow:${REVIEW_EFFECT}`, payload: { taskId: run.taskId } });
      }
      return;
    }
    // IN-93: the post leaves through the outbox, so a refused move (thrown below) drops it with the review.
    await this.outbox.enqueue(tx, { type: POST_EFFECT, destination: `workflow:${POST_EFFECT}`, payload: { reviewId } });
    try {
      await this.gate.settle(tx, run.taskId, ACTOR, `security review ${reviewId}`);
    } catch (e) {
      // IN-93: thrown, so the savepoint drops the security review with the refused move.
      if (e instanceof ProblemException && e.getStatus() < 500) {
        throw new ProblemException(409, 'SECURITY_REFUSED', 'The security review cannot move the task', clip(e.detail ?? e.message), { runErrorClass: 'AGENT_BLOCKED' });
      }
      throw e;
    }
  }

  /**
   * The findings: every finding of each scanner's latest successful scan (source scanner), then the agent's. An agent
   * finding of source `scanner` at a scanner finding's file and line is triage of it: it is kept in `details.triage`
   * and may raise the severity, never lower it; its false-positive note does not close the finding (only a person
   * may). Any other agent finding is stored as manual.
   */
  private findings(scans: ScannerRunRow[], report: SecurityReport): FindingRow[] {
    const rows: FindingRow[] = scans.flatMap((s) => s.findings.map((f): FindingRow => ({
      source: 'scanner', scanner: s.scanner, scannerRunId: s.id, cwe: f.cwe ?? null, severity: f.severity, file: f.file ?? null,
      line: f.line ?? null, title: f.title, details: { ruleId: f.ruleId }, status: 'open',
    })));
    for (const f of report.findings) {
      const triage = { title: f.title, severity: f.severity, exploitScenario: f.exploitScenario, remediation: f.remediation, ...(f.falsePositive ? { falsePositive: f.falsePositive } : {}) };
      const match = f.source === 'scanner' ? rows.find((r) => r.source === 'scanner' && !r.details.triage && r.file === (f.file ?? null) && r.line === (f.line ?? null)) : undefined;
      if (match) {
        match.details = { ...match.details, triage };
        if (RANK[f.severity] < RANK[match.severity]) match.severity = f.severity;
        continue;
      }
      rows.push({
        source: 'manual', scanner: null, scannerRunId: null, cwe: f.cwe ?? null, severity: f.severity, file: f.file ?? null, line: f.line ?? null,
        title: f.title, details: { exploitScenario: f.exploitScenario, remediation: f.remediation, reportedSource: f.source, ...(f.falsePositive ? { falsePositive: f.falsePositive } : {}) },
        // The agent's own finding that it calls a false positive is not a finding.
        status: f.falsePositive ? 'false_positive' : 'open',
      });
    }
    return rows;
  }

  private async onCompleted(tx: Tx, run: AgentRunRow): Promise<void> {
    if (run.purpose !== SECURITY_PURPOSE || !run.taskId || run.status === 'SUCCEEDED') return;
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, run.taskId)).for('update');
    if (!task || !REVIEWABLE.includes(task.status)) return;
    const pinned = (run.input as { pullRequest?: { id?: string; headSha?: string } }).pullRequest;
    const [pr] = pinned?.id ? await tx.select({ headSha: pullRequests.headSha, state: pullRequests.state }).from(pullRequests).where(eq(pullRequests.id, pinned.id)) : [];
    if (pr?.state !== 'open' || pr.headSha !== pinned?.headSha) {
      // IN-100: a failure on an older head says nothing about the current one, which needs its own runs.
      await this.outbox.enqueue(tx, { type: REVIEW_EFFECT, destination: `workflow:${REVIEW_EFFECT}`, payload: { taskId: task.id } });
      return;
    }
    const code = (run.error as { code?: string } | null)?.code ?? 'UNKNOWN';
    this.logger.warn(`security run ${run.id} ended ${run.status} (${code}): blocking task ${task.id}`);
    await this.workflow.transition({ taskId: task.id, to: 'BLOCKED', actor: ACTOR, expectedVersion: task.version, reason: `security run ${run.status}: ${code}` }, tx);
  }
}

/**
 * IN-109 (doc 05 §5.9): a scanner finding the PO triaged stays triaged in later scans of the same repository, scanner,
 * rule and file (the line may move); the PO's latest triage wins, and a finding carried this way names its source.
 */
async function carryTriage(tx: Tx, repositoryId: string, rows: FindingRow[]): Promise<void> {
  const scanned = rows.filter((r) => r.source === 'scanner' && typeof r.details.ruleId === 'string');
  if (!scanned.length) return;
  const triaged = await tx
    .select()
    .from(securityFindings)
    .where(and(
      eq(securityFindings.repositoryId, repositoryId),
      eq(securityFindings.source, 'scanner'),
      sql`${securityFindings.details} ? 'humanTriage'`,
      sql`NOT (${securityFindings.details}->'humanTriage' ? 'from')`,
    ))
    .orderBy(desc(sql`${securityFindings.details}->'humanTriage'->>'triagedAt'`));
  // Final review I2: scanner findings carry no fingerprint, so a triage carries only while it cannot hide a new
  // instance: the file is known and this scan has no more findings of the rule in it than the PO triaged in that review.
  const key = (f: { scanner: string | null; file: string | null; details: Record<string, unknown> }) => `${f.scanner}\u0000${String(f.details.ruleId)}\u0000${f.file}`;
  const now = new Map<string, number>();
  for (const r of scanned) now.set(key(r), (now.get(key(r)) ?? 0) + 1);
  for (const r of scanned) {
    if (r.file === null) continue;
    const by = triaged.find((t) => key(t) === key(r));
    if (!by) continue;
    const covered = triaged.filter((t) => key(t) === key(r) && t.reviewId === by.reviewId).length;
    if ((now.get(key(r)) ?? 0) > covered) continue;
    const human = by.details.humanTriage as { status: FindingRow['status']; note: string; triagedBy: string; triagedAt: string };
    r.status = human.status;
    r.details = { ...r.details, humanTriage: { ...human, from: by.id } };
  }
}
