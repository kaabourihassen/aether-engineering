import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, ilike, inArray, type SQL, sql } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { AuditService } from '../audit/audit.service.js';
import { WorkspacesService, type WorkspaceSummary } from '../workspaces/workspaces.service.js';
import { newId } from '../common/ids.js';
import { problems } from '../common/problem.js';
import { DB, type Db, type DbOrTx, type Tx } from '../database/database.module.js';
import {
  type AcceptanceCriterionRow,
  acceptanceCriteria,
  projects,
  repositories,
  type RequiredRole,
  taskDependencies,
  type TaskKind,
  type TaskRow,
  type TaskStatus,
  tasks,
} from '../database/schema.js';
import { lockDependencies, wouldCreateCycle } from './dag.js';
import { retryOnConflict } from '../database/tx-retry.js';

export interface CreateTaskInput {
  kind: TaskKind;
  title: string;
  description?: string;
  type?: 'feature' | 'bugfix' | 'infrastructure';
  parentId?: string;
  priority?: 'P0' | 'P1' | 'P2' | 'P3';
  requiredRole?: RequiredRole;
  repositoryId?: string;
  criteria?: Array<{ ref: string; text: string }>;
  spec?: Record<string, unknown>;
}

export interface TaskDetail {
  task: TaskRow;
  criteria: AcceptanceCriterionRow[];
  dependsOn: TaskRow[];
  dependents: TaskRow[];
  workspace: WorkspaceSummary | null;
}

export interface TaskFilter {
  status?: TaskStatus;
  kind?: TaskKind;
  role?: RequiredRole;
  parentId?: string;
  q?: string;
}

/** The parent kind each kind requires (epics are roots). */
const PARENT_KIND: Record<TaskKind, TaskKind | null> = { epic: null, story: 'epic', task: 'story' };
const FINISHED: readonly TaskStatus[] = ['DONE', 'CANCELLED', 'REJECTED'];
const NOT_STARTED: readonly TaskStatus[] = ['CREATED', 'PLANNING', 'READY'];

export type DerivedStatus = 'PLANNED' | 'IN_PROGRESS' | 'DONE';

/**
 * Doc 12: an epic or story is DONE when every child is finished (and it has one), IN_PROGRESS once any child has
 * started, PLANNED otherwise. A task child counts by its status; a story child of an epic by its own derived status.
 */
export function deriveStatuses(nodes: Array<{ id: string; parentId: string | null; kind: TaskKind; status: TaskStatus }>): Map<string, DerivedStatus> {
  const children = new Map<string, typeof nodes>();
  for (const n of nodes) if (n.parentId) children.set(n.parentId, [...(children.get(n.parentId) ?? []), n]);
  const out = new Map<string, DerivedStatus>();
  const progress = (n: (typeof nodes)[number]): DerivedStatus => {
    if (n.kind === 'task') return FINISHED.includes(n.status) ? 'DONE' : NOT_STARTED.includes(n.status) ? 'PLANNED' : 'IN_PROGRESS';
    const cached = out.get(n.id);
    if (cached) return cached;
    const kids = (children.get(n.id) ?? []).map(progress);
    const status: DerivedStatus = kids.length > 0 && kids.every((k) => k === 'DONE') ? 'DONE' : kids.some((k) => k !== 'PLANNED') ? 'IN_PROGRESS' : 'PLANNED';
    out.set(n.id, status);
    return status;
  };
  for (const n of nodes) if (n.kind !== 'task') progress(n);
  return out;
}

@Injectable()
export class TasksService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly workspaces: WorkspacesService,
  ) {}

  async create(projectId: string, input: CreateTaskInput, actor: Actor, tx?: Tx): Promise<TaskRow> {
    this.validate(input);
    const run = async (tx: Tx): Promise<TaskRow> => {
      // Row lock on the project serialises key allocation: keys are gap-free and unique.
      const [project] = await tx
        .update(projects)
        .set({ taskSeq: sql`${projects.taskSeq} + 1` })
        .where(eq(projects.id, projectId))
        .returning({ key: projects.key, seq: projects.taskSeq });
      if (!project) throw problems.notFound('Project');

      await this.checkParent(tx, projectId, input);
      if (input.repositoryId) {
        const [repo] = await tx.select({ projectId: repositories.projectId }).from(repositories).where(eq(repositories.id, input.repositoryId));
        if (!repo || repo.projectId !== projectId) throw problems.validation([{ path: 'repositoryId', message: 'repository not found in this project' }]);
      }

      const [task] = await tx
        .insert(tasks)
        .values({
          id: newId(),
          projectId,
          key: `${project.key}-${project.seq}`,
          kind: input.kind,
          type: input.type ?? null,
          parentId: input.parentId ?? null,
          title: input.title.trim(),
          description: input.description ?? '',
          priority: input.priority ?? 'P2',
          requiredRole: input.requiredRole ?? null,
          repositoryId: input.repositoryId ?? null,
          spec: input.spec ?? {},
          createdByActor: actor,
        })
        .returning();
      if (input.criteria?.length) {
        await tx.insert(acceptanceCriteria).values(
          input.criteria.map((c, position) => ({ id: newId(), taskId: task!.id, ref: c.ref, text: c.text, position })),
        );
      }
      await this.audit.append(tx, {
        actor, action: 'task.created', projectId, subject: { type: 'task', id: task!.id },
        data: { key: task!.key, kind: task!.kind, parentId: task!.parentId },
      });
      return task!;
    };
    return tx ? run(tx) : retryOnConflict(() => this.db.transaction(run));
  }

  async addDependency(taskId: string, dependsOnId: string, actor: Actor): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [task, dep] = await Promise.all([this.load(tx, taskId), this.load(tx, dependsOnId)]);
      if (task.projectId !== dep.projectId) {
        throw problems.validation([{ path: 'dependsOnId', message: 'dependency must be in the same project' }]);
      }
      if (task.kind !== 'task' || dep.kind !== 'task') {
        // Epics and stories never reach DONE themselves, so a dependency on one could never be satisfied.
        throw problems.validation([{ path: 'dependsOnId', message: 'dependencies link tasks, not epics or stories' }]);
      }
      await lockDependencies(tx, task.projectId);
      if (await wouldCreateCycle(tx, taskId, dependsOnId)) {
        throw problems.conflict('DEPENDENCY_CYCLE', `${task.key} → ${dep.key} would create a dependency cycle`);
      }
      const inserted = await tx.insert(taskDependencies).values({ taskId, dependsOnId }).onConflictDoNothing().returning();
      if (inserted.length) {
        await this.audit.append(tx, {
          actor, action: 'task.dependency_added', projectId: task.projectId, subject: { type: 'task', id: taskId },
          data: { dependsOnId, dependsOnKey: dep.key },
        });
      }
    });
  }

  async removeDependency(taskId: string, dependsOnId: string, actor: Actor): Promise<void> {
    await this.db.transaction(async (tx) => {
      const task = await this.load(tx, taskId);
      const removed = await tx
        .delete(taskDependencies)
        .where(and(eq(taskDependencies.taskId, taskId), eq(taskDependencies.dependsOnId, dependsOnId)))
        .returning();
      if (removed.length) {
        await this.audit.append(tx, {
          actor, action: 'task.dependency_removed', projectId: task.projectId, subject: { type: 'task', id: taskId }, data: { dependsOnId },
        });
      }
    });
  }

  async get(id: string): Promise<TaskDetail> {
    const task = await this.load(this.db, id);
    const [criteria, dependsOn, dependents, workspace] = await Promise.all([
      this.db.select().from(acceptanceCriteria).where(eq(acceptanceCriteria.taskId, id)).orderBy(asc(acceptanceCriteria.position)),
      this.related(sql`SELECT depends_on_id FROM task_dependencies WHERE task_id = ${id}`),
      this.related(sql`SELECT task_id FROM task_dependencies WHERE depends_on_id = ${id}`),
      this.workspaces.summaryOf(id),
    ]);
    return { task, criteria, dependsOn, dependents, workspace };
  }

  async list(projectId: string, filter: TaskFilter): Promise<TaskRow[]> {
    const conds: SQL[] = [eq(tasks.projectId, projectId)];
    if (filter.status) conds.push(eq(tasks.status, filter.status));
    if (filter.kind) conds.push(eq(tasks.kind, filter.kind));
    if (filter.role) conds.push(eq(tasks.requiredRole, filter.role));
    if (filter.parentId) conds.push(eq(tasks.parentId, filter.parentId));
    if (filter.q) conds.push(ilike(tasks.title, `%${filter.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`));
    return this.db.select().from(tasks).where(and(...conds)).orderBy(asc(tasks.id));
  }

  /** Epics and stories have no state machine: their status is derived from their children (doc 12). */
  async derivedStatus(id: string): Promise<DerivedStatus> {
    const parent = await this.load(this.db, id);
    if (parent.kind === 'task') throw problems.validation([{ path: 'id', message: 'only epics and stories have a derived status' }]);
    return (await this.derivedStatuses(parent.projectId)).get(id)!;
  }

  /** The board (IN-43): every listed epic and story carries its derived status, computed in one query. */
  async board(projectId: string, filter: TaskFilter): Promise<Array<TaskRow & { derivedStatus: DerivedStatus | null }>> {
    const rows = await this.list(projectId, filter);
    const derived = rows.some((r) => r.kind !== 'task') ? await this.derivedStatuses(projectId) : new Map<string, DerivedStatus>();
    return rows.map((r) => ({ ...r, derivedStatus: r.kind === 'task' ? null : (derived.get(r.id) ?? 'PLANNED') }));
  }

  private async derivedStatuses(projectId: string): Promise<Map<string, DerivedStatus>> {
    const nodes = await this.db.select({ id: tasks.id, parentId: tasks.parentId, kind: tasks.kind, status: tasks.status }).from(tasks).where(eq(tasks.projectId, projectId));
    return deriveStatuses(nodes);
  }

  private async related(ids: SQL): Promise<TaskRow[]> {
    return this.db.select().from(tasks).where(inArray(tasks.id, sql`(${ids})`)).orderBy(asc(tasks.id));
  }

  private async load(tx: DbOrTx, id: string): Promise<TaskRow> {
    const [row] = await tx.select().from(tasks).where(eq(tasks.id, id));
    if (!row) throw problems.notFound('Task');
    return row;
  }

  private async checkParent(tx: Tx, projectId: string, input: CreateTaskInput): Promise<void> {
    const required = PARENT_KIND[input.kind];
    if (!input.parentId) {
      // Stories and tasks may be created standalone (e.g. a PO's ad-hoc task); epics must not have a parent.
      return;
    }
    const [parent] = await tx.select({ kind: tasks.kind, projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, input.parentId));
    if (!parent || parent.projectId !== projectId) throw problems.validation([{ path: 'parentId', message: 'parent not found in this project' }]);
    if (required === null) throw problems.validation([{ path: 'parentId', message: 'an epic cannot have a parent' }]);
    if (parent.kind !== required) {
      throw problems.validation([{ path: 'parentId', message: `a ${input.kind} must belong to a ${required}, not a ${parent.kind}` }]);
    }
  }

  private validate(input: CreateTaskInput): void {
    const errors: Array<{ path: string; message: string }> = [];
    if (!input.title?.trim()) errors.push({ path: 'title', message: 'is required' });
    if (input.kind !== 'task' && (input.type || input.requiredRole)) {
      errors.push({ path: input.type ? 'type' : 'requiredRole', message: 'only tasks have a type and required role' });
    }
    const refs = new Set<string>();
    for (const [i, c] of (input.criteria ?? []).entries()) {
      if (!c.ref?.trim() || !c.text?.trim()) errors.push({ path: `criteria.${i}`, message: 'ref and text are required' });
      if (refs.has(c.ref)) errors.push({ path: `criteria.${i}.ref`, message: `duplicate ref ${c.ref}` });
      refs.add(c.ref);
    }
    if (errors.length) throw problems.validation(errors);
  }
}
