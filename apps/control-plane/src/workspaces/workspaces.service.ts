import type { ExecutionProfile, ReconciliationReport } from '@aether/contracts';
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service.js';
import type { Actor } from '../audit/audit-hash.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { newId } from '../common/ids.js';
import { DB, type Db, type DbOrTx, type Tx } from '../database/database.module.js';
import { githubInstallations, repositories, type TaskRow, tasks, type TaskStatus, workspaces, type WorkspaceRow, type WorkspaceStatus } from '../database/schema.js';
import { GithubApp } from '../github/github-app.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { WorkflowHooks } from '../workflow/policy-hooks.js';
import { platformBranch, workspaceHostPath } from './branch.js';
import { type BaseUpdate, ExecutorClient, ExecutorRejected } from './executor.client.js';

/** What the task detail shows of the task's write workspace. */
export interface WorkspaceSummary {
  id: string;
  status: WorkspaceRow['status'];
  branch: string;
  baseSha: string | null;
  error: string | null;
}

/** Task statuses whose transition carries the `workspace.teardown` effect (doc 12 T10, T17, T23; doc 11 §3). */
const TEARDOWN_ON: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['MERGED', 'CANCELLED', 'REJECTED']);

/** PROVISIONING workspaces re-submitted per reconcile tick (I-4a), oldest first. */
const RECONCILE_BATCH = 20;

/**
 * Workspace records (doc 08, IN-47). The rows are written inside the task transition's transaction; the executor is
 * called later by the `workspace.provision` / `workspace.teardown` effects the same transition put in the outbox.
 */
@Injectable()
export class WorkspacesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WorkspacesService.name);
  private timer?: NodeJS.Timeout;
  private reconciling = false;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly hooks: WorkflowHooks,
    private readonly executor: ExecutorClient,
    private readonly audit: AuditService,
    private readonly github: GithubApp,
    private readonly outbox: OutboxService,
  ) {}

  /** Every workspace that is not DELETED, for the executor's reconciliation (doc 11 §9). */
  async states(): Promise<{ workspaceId: string; status: WorkspaceStatus }[]> {
    const rows = await this.db
      .select({ workspaceId: workspaces.id, status: workspaces.status })
      .from(workspaces)
      .where(ne(workspaces.status, 'DELETED'))
      .orderBy(asc(workspaces.createdAt))
      .limit(10_000);
    return rows;
  }

  /**
   * An executor's reconciliation report: READY or SUSPENDED workspaces whose worktree is missing go back to
   * PROVISIONING (the reconcile tick provisions them again; an existing branch is reused), and a report that found
   * something, or a startup pass, is audited so the PO sees orphan worktrees kept for confirmation.
   */
  async applyReport(report: ReconciliationReport): Promise<void> {
    await this.db.transaction(async (tx) => {
      if (report.missing.length > 0) {
        const repaired = await tx
          .update(workspaces)
          .set({ status: 'PROVISIONING', error: 'worktree missing on the executor', updatedAt: new Date(), version: sql`${workspaces.version} + 1` })
          .where(and(inArray(workspaces.id, report.missing), inArray(workspaces.status, ['READY', 'SUSPENDED'])))
          .returning({ id: workspaces.id });
        if (repaired.length > 0) this.logger.warn(`re-provisioning ${repaired.length} workspace(s) missing on ${report.workerId}`);
      }
      const found = report.containersRemoved > 0 || report.missing.length > 0 || report.orphans.length > 0;
      if (!found && !report.startup) return;
      await this.audit.append(tx, {
        actor: { type: 'service', service: 'executor' },
        action: 'workspace.reconciled',
        subject: { type: 'executor', id: report.workerId },
        data: { ...report },
      });
    });
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * I-4a: the executor provisions in the background and answers 202 until the worktree is ready, so PROVISIONING
   * workspaces are submitted again on a tick (idempotent: the executor returns the job's state). The same tick
   * re-provisions READY workspaces that reconciliation found missing on the executor.
   */
  async reconcileProvisioning(): Promise<void> {
    if (this.reconciling) return;
    this.reconciling = true;
    try {
      const rows = await this.db
        .select({ taskId: workspaces.taskId })
        .from(workspaces)
        .where(and(eq(workspaces.status, 'PROVISIONING'), eq(workspaces.mode, 'write')))
        .orderBy(asc(workspaces.updatedAt))
        .limit(RECONCILE_BATCH);
      for (const { taskId } of rows) {
        try {
          await this.provision(taskId);
        } catch (err) {
          this.logger.warn(`re-provisioning the workspace of task ${taskId} failed: ${String(err)}`);
        }
      }
    } finally {
      this.reconciling = false;
    }
  }

  onModuleInit(): void {
    this.hooks.onTaskTransitioned(async (tx, task) => {
      if (task.status === 'ASSIGNED') await this.requestProvision(tx, task);
      else if (TEARDOWN_ON.has(task.status)) await this.requestTeardown(tx, task.id);
    });
    // The effects run after commit (outbox relay); a throw makes the relay retry with backoff.
    this.hooks.onEffect('workspace.provision', (p) => this.provision(String(p.taskId)));
    this.hooks.onEffect('workspace.teardown', (p) => this.teardown(String(p.taskId)));
    // IN-136: the executor snapshots the profile at provisioning; a change is pushed to the live workspaces.
    this.hooks.onRepositoryUpdated(async (tx, repo, fields) => {
      if (!fields.includes('executionProfile')) return;
      await this.outbox.enqueue(tx, { type: 'workspace.profile', destination: 'workflow:workspace.profile', payload: { repositoryId: repo.id } });
    });
    this.hooks.onEffect('workspace.profile', (p) => this.pushProfile(String(p.repositoryId)));
    if (!this.config.BACKGROUND_JOBS) return;
    this.timer = setInterval(() => {
      this.reconcileProvisioning().catch((e: unknown) => this.logger.error(`workspace reconcile failed: ${String(e)}`));
    }, this.config.WORKSPACE_RECONCILE_INTERVAL_MS);
  }

  /**
   * The `workspace.provision` effect: asks the executor for the worktree of the task's PROVISIONING workspace.
   * A refusal (4xx) is final and marks the workspace ERROR; an outage throws so the outbox retries.
   */
  async provision(taskId: string): Promise<void> {
    const ws = await this.writeWorkspaceOf(taskId);
    if (ws?.status !== 'PROVISIONING') return; // none, already READY, or torn down before the effect ran
    const [row] = await this.db
      .select({
        projectId: tasks.projectId, taskKey: tasks.key, cloneUrl: repositories.cloneUrl,
        defaultBranch: repositories.defaultBranch, executionProfile: repositories.executionProfile,
        source: repositories.source, githubRepoId: repositories.githubRepoId, installation: githubInstallations.installationId,
      })
      .from(tasks)
      .innerJoin(repositories, eq(repositories.id, ws.repositoryId))
      .leftJoin(githubInstallations, eq(githubInstallations.id, repositories.installationId))
      .where(eq(tasks.id, taskId));
    if (!row?.cloneUrl) {
      await this.setStatus(ws.id, 'PROVISIONING', 'ERROR', { error: 'repository has no source' });
      return;
    }
    // IN-78: a GitHub repository is fetched with a contents:read token limited to it (private repositories need one).
    const token = row.source === 'github' && row.installation !== null && row.githubRepoId !== null
      ? await this.github.require().broker.token({ installationId: row.installation, repositoryIds: [row.githubRepoId], permissions: { contents: 'read' } })
      : undefined;
    try {
      const result = await this.executor.provision({
        workspaceId: ws.id, repositoryId: ws.repositoryId, projectId: row.projectId, cloneUrl: row.cloneUrl,
        baseRef: row.defaultBranch, branch: ws.branch, mode: ws.mode,
        // Validated at registration (ExecutionProfile@1); the executor keeps this snapshot for the workspace's life.
        executionProfile: row.executionProfile as unknown as ExecutionProfile,
        taskKey: row.taskKey, // the Aether-Task commit trailer (M3c)
        ...(token ? { token } : {}),
      });
      if (result === null) return; // still running on the executor: the reconcile tick submits it again
      // IN-64: READY and the developer run it allows commit together; a failing hook rolls READY back, so the
      // outbox retry provisions (idempotently) and activates again (final review I3).
      await this.db.transaction(async (tx) => {
        if (await this.setStatus(ws.id, 'PROVISIONING', 'READY', { baseSha: result.baseSha, headSha: result.baseSha, error: null }, tx)) {
          await this.hooks.workspaceReady(tx, taskId);
        }
      });
    } catch (err) {
      if (!(err instanceof ExecutorRejected)) throw err;
      this.logger.warn(`workspace ${ws.id} provisioning refused: ${err.detail}`);
      await this.setStatus(ws.id, 'PROVISIONING', 'ERROR', { error: err.detail });
    }
  }

  /**
   * M3e (IN-63): asks the executor for the task branch's current head and stores it on the workspace row, where the
   * T5 guards read it. Called outside any transaction (a network call). Null when the task has no READY/IN_USE
   * workspace or the executor cannot say; the stored values are then left as they were.
   */
  async refreshHead(taskId: string): Promise<{ headSha: string; ahead: number; dirty: boolean } | null> {
    const ws = await this.writeWorkspaceOf(taskId);
    if (!ws || (ws.status !== 'READY' && ws.status !== 'IN_USE')) return null;
    let state;
    try {
      state = await this.executor.gitState(ws.id);
    } catch (err) {
      this.logger.warn(`head of workspace ${ws.id} unavailable: ${String(err)}`);
      return null;
    }
    await this.db
      .update(workspaces)
      .set({ headSha: state.headSha, commitsAhead: state.ahead, headDirty: state.dirty, updatedAt: new Date() })
      .where(eq(workspaces.id, ws.id));
    return { headSha: state.headSha, ahead: state.ahead, dirty: state.dirty };
  }

  /** The `workspace.teardown` effect: removes the worktree on the executor, then marks the workspace DELETED. */
  async teardown(taskId: string): Promise<void> {
    const [ws] = await this.db
      .select()
      .from(workspaces)
      .where(and(eq(workspaces.taskId, taskId), eq(workspaces.status, 'TEARING_DOWN')))
      .orderBy(desc(workspaces.createdAt))
      .limit(1);
    if (!ws) return;
    await this.executor.teardown(ws.id);
    await this.setStatus(ws.id, 'TEARING_DOWN', 'DELETED', { containerId: null });
  }

  /** Compare-and-set on status, so a late effect never overwrites a newer state (e.g. READY after a teardown). */
  private async setStatus(id: string, from: WorkspaceStatus, to: WorkspaceStatus, set: Partial<WorkspaceRow> = {}, tx?: Tx): Promise<boolean> {
    const changed = await (tx ?? this.db)
      .update(workspaces)
      .set({ ...set, status: to, updatedAt: new Date(), version: sql`${workspaces.version} + 1` })
      .where(and(eq(workspaces.id, id), eq(workspaces.status, from)))
      .returning({ id: workspaces.id });
    return changed.length > 0;
  }

  /**
   * Creates the task's write workspace in PROVISIONING, or returns the one it already has. Null when the task has no
   * repository, or its repository has no source (IN-44): such tasks run without a workspace.
   */
  async requestProvision(tx: Tx, task: TaskRow): Promise<WorkspaceRow | null> {
    if (!task.repositoryId) return null;
    const [repo] = await tx.select().from(repositories).where(eq(repositories.id, task.repositoryId)).limit(1);
    if (!repo?.cloneUrl) return null;
    const existing = await this.writeWorkspaceOf(task.id, tx);
    if (existing) return existing;
    const id = newId();
    // Registration validated the profile (ExecutionProfile@1), so sandboxImage is one of the image names.
    const { sandboxImage } = repo.executionProfile as unknown as ExecutionProfile;
    await tx
      .insert(workspaces)
      .values({
        id, taskId: task.id, repositoryId: repo.id, mode: 'write', branch: platformBranch({ type: task.type, key: task.key, title: task.title }), baseSha: '',
        hostPath: workspaceHostPath(id), sandboxImage, status: 'PROVISIONING',
      })
      .onConflictDoNothing({ target: workspaces.taskId, where: sql`mode = 'write' AND status <> 'DELETED'` });
    return this.writeWorkspaceOf(task.id, tx);
  }

  /**
   * IN-136: the `workspace.profile` effect. Sends the repository's current profile (read now, so the latest change
   * wins whatever the order) to each of its live workspaces. An outage throws so the outbox retries; a workspace the
   * executor no longer has is skipped.
   */
  async pushProfile(repositoryId: string): Promise<void> {
    const [repo] = await this.db.select({ executionProfile: repositories.executionProfile }).from(repositories).where(eq(repositories.id, repositoryId)).limit(1);
    if (!repo?.executionProfile) return;
    const live = await this.db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(and(eq(workspaces.repositoryId, repositoryId), inArray(workspaces.status, ['READY', 'IN_USE', 'SUSPENDED'])));
    for (const ws of live) await this.executor.replaceProfile(ws.id, repo.executionProfile as unknown as ExecutionProfile);
  }

  /** Marks the task's live write workspace TEARING_DOWN; the teardown effect removes it on the executor. */
  async requestTeardown(tx: Tx, taskId: string): Promise<void> {
    await tx
      .update(workspaces)
      .set({ status: 'TEARING_DOWN', updatedAt: new Date(), version: sql`${workspaces.version} + 1` })
      .where(and(eq(workspaces.taskId, taskId), eq(workspaces.mode, 'write'), ne(workspaces.status, 'DELETED')));
  }

  /** The task's write workspace that is not DELETED, if any (at most one: one_write_ws_per_task). */
  /**
   * IN-144: before the PO resumes a developer task, its branch takes in what merged on the default branch since it
   * was cut (a task started before its prerequisite merged cannot pass its suites otherwise). A merge commit, never
   * a rebase; a conflict leaves the branch as it was. Never fails the unblock: every outcome is audited.
   */
  async updateFromBase(taskId: string, actor: Actor, opts: { keepConflicts?: boolean } = {}): Promise<(BaseUpdate & { defaultBranch: string }) | null> {
    const ws = await this.writeWorkspaceOf(taskId);
    if (!ws || !['READY', 'IN_USE'].includes(ws.status)) return null;
    const [row] = await this.db
      .select({ projectId: tasks.projectId, defaultBranch: repositories.defaultBranch, source: repositories.source, githubRepoId: repositories.githubRepoId, installation: githubInstallations.installationId })
      .from(tasks)
      .innerJoin(repositories, eq(repositories.id, ws.repositoryId))
      .leftJoin(githubInstallations, eq(githubInstallations.id, repositories.installationId))
      .where(eq(tasks.id, taskId));
    if (!row) return null;
    const subject = { type: 'workspace', id: ws.id };
    try {
      const token = row.source === 'github' && row.installation !== null && row.githubRepoId !== null
        ? await this.github.require().broker.token({ installationId: row.installation, repositoryIds: [row.githubRepoId], permissions: { contents: 'read' } })
        : undefined;
      const r = await this.executor.updateBase(ws.id, { defaultBranch: row.defaultBranch, ...(token ? { token } : {}), ...(opts.keepConflicts ? { keepConflicts: true } : {}) });
      if (r.updated) {
        await this.audit.record({ actor, action: 'workspace.base_updated', projectId: row.projectId, subject, data: { taskId, defaultBranch: row.defaultBranch, baseSha: r.baseSha, headSha: r.headSha } });
      } else if (r.conflict) {
        await this.audit.record({ actor, action: 'workspace.base_update_conflict', projectId: row.projectId, subject, data: { taskId, defaultBranch: row.defaultBranch, conflicts: r.conflicts, inProgress: r.inProgress === true } });
      }
      return { ...r, defaultBranch: row.defaultBranch };
    } catch (err) {
      this.logger.warn(`updating workspace ${ws.id} from ${row.defaultBranch} failed: ${(err as Error).message}`);
      await this.audit.record({ actor, action: 'workspace.base_update_failed', projectId: row.projectId, subject, data: { taskId, detail: (err as Error).message.slice(0, 500) } });
      return null;
    }
  }

  async writeWorkspaceOf(taskId: string, db: DbOrTx = this.db): Promise<WorkspaceRow | null> {
    const [row] = await db
      .select()
      .from(workspaces)
      .where(and(eq(workspaces.taskId, taskId), eq(workspaces.mode, 'write'), ne(workspaces.status, 'DELETED')))
      .limit(1);
    return row ?? null;
  }

  async summaryOf(taskId: string): Promise<WorkspaceSummary | null> {
    const ws = await this.writeWorkspaceOf(taskId);
    return ws ? { id: ws.id, status: ws.status, branch: ws.branch, baseSha: ws.baseSha || null, error: ws.error } : null;
  }
}
