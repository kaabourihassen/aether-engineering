import type { ExecutionProfile } from '@aether/contracts';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { and, eq, ne, sql } from 'drizzle-orm';
import { newId } from '../common/ids.js';
import { DB, type Db, type DbOrTx, type Tx } from '../database/database.module.js';
import { repositories, type TaskRow, type TaskStatus, workspaces, type WorkspaceRow } from '../database/schema.js';
import { WorkflowHooks } from '../workflow/policy-hooks.js';
import { workspaceBranch, workspaceHostPath } from './branch.js';

/** What the task detail shows of the task's write workspace. */
export interface WorkspaceSummary {
  id: string;
  status: WorkspaceRow['status'];
  branch: string;
  baseSha: string | null;
  error: string | null;
}

/** Task statuses whose transition carries the `workspace.teardown` effect (doc 12 T17, T23). */
const TEARDOWN_ON: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['MERGED', 'CANCELLED']);

/**
 * Workspace records (doc 08, IN-47). The rows are written inside the task transition's transaction; the executor is
 * called later by the `workspace.provision` / `workspace.teardown` effects the same transition put in the outbox.
 */
@Injectable()
export class WorkspacesService implements OnModuleInit {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly hooks: WorkflowHooks,
  ) {}

  onModuleInit(): void {
    this.hooks.onTaskTransitioned(async (tx, task) => {
      if (task.status === 'ASSIGNED') await this.requestProvision(tx, task);
      else if (TEARDOWN_ON.has(task.status)) await this.requestTeardown(tx, task.id);
    });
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
        id, taskId: task.id, repositoryId: repo.id, mode: 'write', branch: workspaceBranch(task.key, id), baseSha: '',
        hostPath: workspaceHostPath(id), sandboxImage, status: 'PROVISIONING',
      })
      .onConflictDoNothing({ target: workspaces.taskId, where: sql`mode = 'write' AND status <> 'DELETED'` });
    return this.writeWorkspaceOf(task.id, tx);
  }

  /** Marks the task's live write workspace TEARING_DOWN; the teardown effect removes it on the executor. */
  async requestTeardown(tx: Tx, taskId: string): Promise<void> {
    await tx
      .update(workspaces)
      .set({ status: 'TEARING_DOWN', updatedAt: new Date(), version: sql`${workspaces.version} + 1` })
      .where(and(eq(workspaces.taskId, taskId), eq(workspaces.mode, 'write'), ne(workspaces.status, 'DELETED')));
  }

  /** The task's write workspace that is not DELETED, if any (at most one: one_write_ws_per_task). */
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
