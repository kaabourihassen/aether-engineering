import { createHash } from 'node:crypto';
import type { ImplementationReport } from '@aether/contracts';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { AuditService } from '../audit/audit.service.js';
import { newId } from '../common/ids.js';
import { problems } from '../common/problem.js';
import { ApprovalsService } from '../approvals/approvals.service.js';
import { DB, type Db } from '../database/database.module.js';
import { retryOnConflict } from '../database/tx-retry.js';
import { OutboxService } from '../outbox/outbox.service.js';
import {
  acceptanceCriteria, agentRuns, agents, approvals, githubInstallations, prCommits, pullRequests, type PullRequestRow, repositories, type TaskRow, tasks, testRuns,
  workspaces,
} from '../database/schema.js';
import { ExecutorClient, ExecutorRejected } from '../workspaces/executor.client.js';
import { WorkflowHooks } from '../workflow/policy-hooks.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import { GithubApp, githubProblem } from './github-app.js';
import { GithubError } from './github.client.js';
import { GithubSyncQueue } from './github-sync.queue.js';
import { prTitle, renderPrBody } from './pr-body.js';

const DIFF_LIMIT = 2 * 1024 * 1024;
/** IN-163: the effect that lifts a task blocked on a workflow change once the PO approved it. */
const WORKFLOW_APPROVED = 'github.workflow_change.approved';
export const WORKFLOW_CHANGE = 'workflow_change';
const WORKFLOWS_PERMISSION =
  'the GitHub App cannot push workflow files: give it the Workflows "Read and write" permission (GitHub → Settings → Developer settings → ' +
  'GitHub Apps → Permissions & events), accept the new permission on the installation, then unblock the task';

export interface WorkflowFileRef { path: string; blobSha: string | null }

/** IN-163: the workflow files of the task's latest approved workflow change, or null when the PO approved none. */
export async function approvedWorkflowFiles(db: Pick<Db, 'select'>, taskId: string): Promise<WorkflowFileRef[] | null> {
  const [a] = await db
    .select({ details: approvals.details })
    .from(approvals)
    .where(and(
      eq(approvals.subjectType, 'task'), eq(approvals.subjectId, taskId), eq(approvals.kind, 'sensitive_operation'), eq(approvals.status, 'approved'),
      sql`${approvals.details}->>'operation' = ${WORKFLOW_CHANGE}`,
    ))
    .orderBy(desc(approvals.decidedAt))
    .limit(1);
  const files = (a?.details as { files?: { path?: unknown; blobSha?: unknown }[] } | undefined)?.files;
  if (!Array.isArray(files)) return null;
  return files.map((f) => ({ path: String(f.path), blobSha: typeof f.blobSha === 'string' ? f.blobSha : null }));
}

export const GITHUB_SYNC: Actor = { type: 'system', component: 'github-sync' };

/** IN-81: the fields of a pull request the API shows; the GitHub node id, body hash, ETags and security marks stay internal. */
export function publicPullRequest(pr: PullRequestRow) {
  const { githubNodeId: _node, bodySha256: _body, body: _text, etag: _etag, checksEtag: _checks, githubUpdatedAt: _seen, securitySha: _sec, securityReasons: _why, ...rest } = pr;
  return rest;
}

interface ApiPull {
  number: number;
  node_id: string;
  html_url: string;
  title: string;
  state: 'open' | 'closed';
  draft?: boolean;
  head: { ref: string; sha: string };
  base: { ref: string; sha: string };
}

/** A refusal no retry can fix: the task is blocked with this reason (T21) and the refusal audited. */
class PolicyRefusal extends Error {
  constructor(
    readonly code: string,
    readonly detail: string,
  ) {
    super(`${code} ${detail}`.trim());
  }
}

/**
 * IN-79: the consumer of T5's `github.pr.ensure` effect. Pushes the task branch's verified head through the executor
 * (contents:write, this repository only), finds or opens the pull request and renders its body (pull_requests:write),
 * records it, and lets T6 (SYS) move the task to PR_OPEN. Every step converges, so an outbox retry after any partial
 * step ends with one pull request and one row. GitHub or executor outages throw and the outbox retries.
 */
@Injectable()
export class PullRequestsService implements OnModuleInit {
  private readonly logger = new Logger(PullRequestsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly github: GithubApp,
    private readonly executor: ExecutorClient,
    private readonly workflow: WorkflowService,
    private readonly audit: AuditService,
    private readonly hooks: WorkflowHooks,
    private readonly queue: GithubSyncQueue,
    private readonly approvals: ApprovalsService,
    private readonly outbox: OutboxService,
  ) {}

  onModuleInit(): void {
    // IN-82: the relay runs effects inside its claim transaction; the push and the GitHub calls run on the queue.
    this.hooks.onEffect('github.pr.ensure', (p) => this.queue.add({ kind: 'ensure', taskId: String(p.taskId) }));
    this.hooks.onApprovalDecided(async (tx, a) => {
      if (a.kind !== 'sensitive_operation' || a.status !== 'approved' || a.subjectType !== 'task' || !a.decidedBy) return;
      if ((a.details as { operation?: unknown }).operation !== WORKFLOW_CHANGE) return;
      await this.outbox.enqueue(tx, { type: WORKFLOW_APPROVED, destination: `workflow:${WORKFLOW_APPROVED}`, payload: { approvalId: a.id } });
    });
    this.hooks.onEffect(WORKFLOW_APPROVED, (p) => this.workflowApproved(String(p.approvalId)));
    // IN-164: a task lifted back to IMPLEMENTATION_COMPLETE (the PO unblocking a push refusal, or an approved
    // workflow change) is pushed again; nothing else would, as T5's effect ran when it first got there.
    this.hooks.onTaskTransitioned(async (tx, task, from) => {
      if (from !== 'BLOCKED' || task.status !== 'IMPLEMENTATION_COMPLETE') return;
      await this.outbox.enqueue(tx, { type: 'github.pr.ensure', destination: 'workflow:github.pr.ensure', payload: { taskId: task.id } });
    });
  }

  /** IN-163: the PO approved the workflow change: the block is lifted, and the branch is then pushed with it (IN-164). */
  async workflowApproved(approvalId: string): Promise<void> {
    const [a] = await this.db.select().from(approvals).where(eq(approvals.id, approvalId));
    if (!a || a.status !== 'approved' || !a.decidedBy) return;
    await retryOnConflict(() => this.db.transaction(async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, a.subjectId)).for('update');
      if (task?.status !== 'BLOCKED' || task.statusBeforeBlock !== 'IMPLEMENTATION_COMPLETE' || !task.blockedReason?.startsWith('PR_POLICY: WORKFLOWS_CHANGED')) return;
      await this.workflow.transition({
        taskId: task.id, to: 'IMPLEMENTATION_COMPLETE', actor: { type: 'human', userId: a.decidedBy! }, expectedVersion: task.version, approvalId: a.id,
        reason: a.decisionNote?.trim() || 'The Product Owner approved the workflow change.',
      }, tx); // the push follows through the IN-164 hook
    }));
  }

  /** IN-163: asks the PO to approve the workflow files at `head` (an older pending ask of the task is superseded). */
  private async askWorkflowApproval(task: TaskRow, workspaceId: string, head: string): Promise<void> {
    const changes = await this.executor.workflowChanges(workspaceId, head);
    const files = changes.files.map((f: { path: string }) => f.path);
    await retryOnConflict(() => this.db.transaction(async (tx) => {
      const live = await tx
        .select({ id: approvals.id, details: approvals.details })
        .from(approvals)
        .where(and(
          eq(approvals.subjectType, 'task'), eq(approvals.subjectId, task.id), eq(approvals.kind, 'sensitive_operation'), eq(approvals.status, 'pending'),
          sql`${approvals.details}->>'operation' = ${WORKFLOW_CHANGE}`,
        ))
        .for('update');
      const same = (d: unknown) => JSON.stringify((d as { files?: unknown }).files) === JSON.stringify(changes.files);
      if (live.some((l) => same(l.details))) return;
      if (live.length) {
        await tx.update(approvals).set({ status: 'superseded' }).where(inArray(approvals.id, live.map((l) => l.id)));
      }
      await this.approvals.request(tx, {
        projectId: task.projectId, kind: 'sensitive_operation', subjectType: 'task', subjectId: task.id, boundSha: head, requestedBy: GITHUB_SYNC,
        summary: `Workflow change in ${task.key}: ${files.join(', ')}`.slice(0, 500),
        details: { operation: WORKFLOW_CHANGE, taskKey: task.key, ...changes },
      });
    }));
  }

  async ensure(taskId: string): Promise<void> {
    const [row] = await this.db
      .select({ task: tasks, repo: repositories, installation: githubInstallations })
      .from(tasks)
      .innerJoin(repositories, eq(repositories.id, tasks.repositoryId))
      .leftJoin(githubInstallations, eq(githubInstallations.id, repositories.installationId))
      .where(eq(tasks.id, taskId));
    if (!row || row.task.status !== 'IMPLEMENTATION_COMPLETE') return; // moved on, or no repository
    const { task, repo, installation } = row;
    if (repo.source !== 'github') return; // IN-12 local repositories are never pushed
    try {
      if (!repo.enabled) throw new PolicyRefusal('', 'repository disabled');
      if (!installation || installation.deletedAt) throw new PolicyRefusal('', 'GitHub installation removed');
      if (installation.suspendedAt) throw new PolicyRefusal('', 'GitHub installation suspended');
      if (repo.githubRepoId === null || !repo.fullName) throw new PolicyRefusal('', 'repository is not linked to GitHub');
      const [ws] = await this.db
        .select()
        .from(workspaces)
        .where(and(eq(workspaces.taskId, taskId), eq(workspaces.mode, 'write'), inArray(workspaces.status, ['READY', 'IN_USE'])))
        .limit(1);
      if (!ws) throw new PolicyRefusal('', 'the task has no ready workspace');
      const [run] = await this.db
        .select({ id: agentRuns.id, agentKey: agentRuns.agentKey, agentVersion: agentRuns.agentVersion, output: agentRuns.output })
        .from(agentRuns)
        .where(and(eq(agentRuns.taskId, taskId), eq(agentRuns.purpose, 'implementation'), eq(agentRuns.status, 'SUCCEEDED')))
        .orderBy(desc(agentRuns.finishedAt))
        .limit(1);
      if (!run?.output) throw new PolicyRefusal('', 'the task has no implementation report');
      const [author] = await this.db.select({ id: agents.id }).from(agents).where(eq(agents.key, run.agentKey));
      if (!author) throw new PolicyRefusal('', `agent ${run.agentKey} is not registered`);

      const { client, broker } = this.github.require();
      const installationId = installation.installationId;
      const scope = { installationId, repositoryIds: [repo.githubRepoId] };
      // The head T5 judged (refreshHead before completion), not whatever the branch is at now: a later commit makes
      // the executor refuse with HEAD_MOVED and the task is blocked (final review I-5).
      const head = ws.headSha;
      if (!head) throw new PolicyRefusal('', 'the task has no verified head');
      // Final review I1: the platform's commit is known before GitHub can report it, so a sync during the push does
      // not take it for an external push; and a head someone else pushed meanwhile is not overwritten below.
      const startedAt = new Date();
      const [known] = await this.db
        .select({ id: pullRequests.id })
        .from(pullRequests)
        .where(and(eq(pullRequests.repositoryId, repo.id), eq(pullRequests.headBranch, ws.branch), eq(pullRequests.state, 'open')))
        .limit(1);
      if (known) await this.db.insert(prCommits).values({ pullRequestId: known.id, sha: head, runId: run.id, pushedAt: startedAt }).onConflictDoNothing();
      // IN-163: a workflow change the PO approved goes out with a token that may push workflows, and only as approved.
      const workflowFiles = await approvedWorkflowFiles(this.db, taskId);
      let pushToken: string;
      try {
        pushToken = await broker.token({ ...scope, permissions: workflowFiles ? { contents: 'write', workflows: 'write' } : { contents: 'write' } });
      } catch (err) {
        if (workflowFiles && err instanceof GithubError && err.status === 422) throw new PolicyRefusal('WORKFLOWS_PERMISSION', WORKFLOWS_PERMISSION);
        throw err;
      }
      try {
        await this.executor.push(ws.id, {
          branch: ws.branch, expectedLocalSha: head, token: pushToken, defaultBranch: repo.defaultBranch, protectedBranches: repo.protectedBranches,
          ...(workflowFiles ? { approvedWorkflowFiles: workflowFiles } : {}),
        });
      } catch (err) {
        if (err instanceof ExecutorRejected && err.code === 'WORKFLOWS_CHANGED') {
          if (workflowFiles && err.detail.startsWith('GitHub refused')) throw new PolicyRefusal('WORKFLOWS_PERMISSION', WORKFLOWS_PERMISSION);
          await this.askWorkflowApproval(task, ws.id, head);
          throw new PolicyRefusal(err.code, `${err.detail}; it is waiting on the approvals page`);
        }
        if (err instanceof ExecutorRejected) throw new PolicyRefusal(err.code || `HTTP_${err.status}`, err.detail);
        throw err;
      }

      const criteria = await this.db
        .select({ id: acceptanceCriteria.id, ref: acceptanceCriteria.ref, text: acceptanceCriteria.text })
        .from(acceptanceCriteria)
        .where(eq(acceptanceCriteria.taskId, taskId))
        .orderBy(asc(acceptanceCriteria.ref));
      const runs = await this.db
        .select()
        .from(testRuns)
        .where(and(eq(testRuns.workspaceId, ws.id), eq(testRuns.headSha, head)))
        .orderBy(desc(testRuns.startedAt));
      const suites = Object.keys((repo.executionProfile as { suites?: Record<string, unknown> }).suites ?? {});
      const body = renderPrBody({
        task: { key: task.key, title: task.title, description: task.description },
        runId: run.id, agent: `${run.agentKey}@${run.agentVersion}`, report: run.output as unknown as ImplementationReport,
        criteria, suites, headSha: head,
        testRuns: runs.map((r) => ({
          id: r.id, suite: r.suite, headSha: r.headSha, exitCode: r.exitCode ?? -1, passed: r.passed ?? 0, failed: r.failed ?? 0, skipped: r.skipped ?? 0,
          dirty: r.dirty, timedOut: r.timedOut, scriptsChanged: r.scriptsChanged, freshInstall: r.freshInstall,
          scriptsCreated: (r.record as { scriptsCreated?: unknown }).scriptsCreated === true,
          notApplicable: (r.record as { notApplicable?: unknown }).notApplicable === true,
        })),
      });
      const title = prTitle(task);

      const prToken = await broker.token({ ...scope, permissions: { pull_requests: 'write' } });
      const auth = { auth: { token: prToken }, installationId };
      const owner = repo.fullName.split('/')[0]!;
      const find = async () =>
        (await client.request<ApiPull[]>('GET', `/repos/${repo.fullName}/pulls?head=${encodeURIComponent(`${owner}:${ws.branch}`)}&state=open`, auth)).data[0];
      let pr = await find();
      if (!pr) {
        try {
          pr = (await client.request<ApiPull>('POST', `/repos/${repo.fullName}/pulls`, {
            ...auth, body: { title, head: ws.branch, base: repo.defaultBranch, body, maintainer_can_modify: false, draft: false },
          })).data;
        } catch (err) {
          // Another ensure opened it first (GitHub answers 422 for a second open PR of a head): adopt that one.
          if (!(err instanceof GithubError && err.status === 422)) throw err;
          pr = await find();
          if (!pr) throw err;
        }
      }
      pr = (await client.request<ApiPull>('PATCH', `/repos/${repo.fullName}/pulls/${pr.number}`, { ...auth, body: { title, body } })).data;

      const now = new Date();
      const movedTo = await this.db.transaction(async (tx) => {
        const [before] = await tx
          .select()
          .from(pullRequests)
          .where(and(eq(pullRequests.repositoryId, repo.id), eq(pullRequests.number, pr.number)))
          .for('update');
        // A sync recorded another head after this ensure began: GitHub moved on, keep its head.
        const moved = before && before.headSha !== head && before.updatedAt >= startedAt ? before.headSha : null;
        const values = {
          id: newId(), taskId, repositoryId: repo.id, number: pr.number, githubNodeId: pr.node_id, url: pr.html_url, title: pr.title,
          headBranch: ws.branch, baseBranch: pr.base.ref, headSha: head, baseSha: pr.base.sha, state: 'open' as const, draft: pr.draft ?? false,
          authorAgentId: author.id, bodySha256: createHash('sha256').update(body).digest('hex'), body, lastSyncedAt: now,
        };
        const [saved] = await tx
          .insert(pullRequests)
          .values(values)
          .onConflictDoUpdate({
            target: [pullRequests.repositoryId, pullRequests.number],
            set: { title: values.title, headSha: moved ?? head, baseSha: values.baseSha, state: 'open', bodySha256: values.bodySha256, body, lastSyncedAt: now, updatedAt: now },
          })
          .returning();
        await tx.insert(prCommits).values({ pullRequestId: saved!.id, sha: head, runId: run.id, pushedAt: now }).onConflictDoNothing();
        if (moved) return moved;
        const [current] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update');
        if (current?.status !== 'IMPLEMENTATION_COMPLETE') return null; // a concurrent ensure moved it already
        await this.workflow.transition(
          { taskId, to: 'PR_OPEN', actor: GITHUB_SYNC, expectedVersion: current.version, evidence: [{ type: 'pull_request', id: saved!.id }] }, tx,
        );
        return null;
      });
      if (movedTo) {
        throw new PolicyRefusal('HEAD_MOVED_ON_GITHUB', `the pull request moved to ${movedTo.slice(0, 7)} while Aether pushed ${head.slice(0, 7)}`);
      }
    } catch (err) {
      // A GitHub refusal no retry fixes (403, 404, 422: no commits, a renamed base, access removed) blocks the task
      // with GitHub's reason; rate limits, 5xx and network failures throw and the outbox retries (final review I-4).
      if (err instanceof GithubError && [403, 404, 422].includes(err.status) && err.code !== 'RATE_LIMITED') {
        await this.block(taskId, new PolicyRefusal(`GITHUB_${err.status}`, err.message));
        return;
      }
      if (!(err instanceof PolicyRefusal)) throw err;
      await this.block(taskId, err);
    }
  }

  /** An ensure that ran out of retries blocks its task (final review C1). */
  async giveUp(taskId: string, message: string): Promise<void> {
    await this.block(taskId, new PolicyRefusal('SYNC_EXHAUSTED', message));
  }

  /** The task's latest pull request, or null (IN-81). */
  async ofTask(taskId: string): Promise<PullRequestRow | null> {
    const [pr] = await this.db.select().from(pullRequests).where(eq(pullRequests.taskId, taskId)).orderBy(desc(pullRequests.createdAt)).limit(1);
    return pr ?? null;
  }

  /** IN-81: GitHub's unified diff of the pull request, at most 2 MiB (the rest is cut and `truncated` set). */
  async diff(id: string): Promise<{ diff: string; truncated: boolean }> {
    const [row] = await this.db
      .select({ pr: pullRequests, repo: repositories, installationId: githubInstallations.installationId })
      .from(pullRequests)
      .innerJoin(repositories, eq(repositories.id, pullRequests.repositoryId))
      .leftJoin(githubInstallations, eq(githubInstallations.id, repositories.installationId))
      .where(eq(pullRequests.id, id));
    if (!row) throw problems.notFound('Pull request');
    if (row.installationId === null || row.repo.githubRepoId === null) throw problems.notFound('Pull request');
    const { client, broker } = this.github.require();
    try {
      const token = await broker.token({
        installationId: row.installationId, repositoryIds: [row.repo.githubRepoId], permissions: { contents: 'read', pull_requests: 'read' },
      });
      const { data } = await client.request<string>('GET', `/repos/${row.repo.fullName}/pulls/${row.pr.number}`, {
        auth: { token }, installationId: row.installationId, headers: { accept: 'application/vnd.github.diff' }, raw: true,
      });
      return data.length > DIFF_LIMIT ? { diff: data.slice(0, DIFF_LIMIT), truncated: true } : { diff: data, truncated: false };
    } catch (err) {
      throw githubProblem(err, `pull request ${row.repo.fullName}#${row.pr.number}`);
    }
  }

  private async block(taskId: string, refusal: PolicyRefusal): Promise<void> {
    const reason = `PR_POLICY: ${refusal.message}`.slice(0, 1000);
    this.logger.warn(`task ${taskId} blocked: ${reason}`);
    await this.db.transaction(async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update');
      if (task?.status !== 'IMPLEMENTATION_COMPLETE') return;
      await this.audit.append(tx, {
        actor: GITHUB_SYNC, action: 'policy.denied', projectId: task.projectId, subject: { type: 'task', id: taskId },
        data: { operation: 'git.push', code: refusal.code || 'PR_POLICY', detail: refusal.detail },
      });
      await this.workflow.transition({ taskId, to: 'BLOCKED', actor: GITHUB_SYNC, expectedVersion: task.version, reason }, tx);
    });
  }
}
