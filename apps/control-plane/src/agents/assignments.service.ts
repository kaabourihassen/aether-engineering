import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { AuditService } from '../audit/audit.service.js';
import { newId } from '../common/ids.js';
import { problems } from '../common/problem.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import { isUniqueViolation } from '../database/pg-errors.js';
import { type AssignmentRole, type AssignmentRow, assignments, tasks } from '../database/schema.js';
import { AgentRegistryService } from './agent-registry.service.js';

/**
 * Task ↔ agent assignments (doc 08 §2, IN-14). The workflow reads the active author as `assignedAuthor`, which is what
 * classes a developer agent as DEV on that task (and only that task). The M2d scheduler is the caller; no HTTP API yet.
 */
@Injectable()
export class AssignmentsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly registry: AgentRegistryService,
  ) {}

  async assign(taskId: string, agentKey: string, role: AssignmentRole, by: Actor, tx?: Tx): Promise<AssignmentRow> {
    const run = async (tx: Tx): Promise<AssignmentRow> => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update');
      if (!task) throw problems.notFound('Task');
      const agent = await this.registry.resolve(agentKey);
      if (!agent.enabled) throw problems.conflict('POLICY_DENIED', `Agent ${agentKey} is disabled`);
      if (role === 'author') {
        if (task.kind !== 'task') throw problems.validation([{ path: 'taskId', message: `only a task can have an author (this is a ${task.kind})` }]);
        if (agent.agent.roleClass !== 'developer') throw problems.validation([{ path: 'agentKey', message: `${agentKey} is not a developer agent` }]);
        const roles = agent.definition.activation.map((a) => a.when?.['task.required_role']).filter((r): r is string => !!r);
        if (!task.requiredRole || !roles.includes(task.requiredRole)) {
          throw problems.validation([{ path: 'agentKey', message: `${agentKey} does not take ${task.requiredRole ?? 'unspecified'} tasks` }]);
        }
      }
      const [row] = await tx
        .insert(assignments)
        .values({ id: newId(), taskId, agentId: agent.agent.id, role, assignedBy: by as Record<string, unknown> })
        .returning();
      await this.audit.append(tx, { actor: by, action: 'task.assigned', projectId: task.projectId, subject: { type: 'task', id: taskId }, data: { agent: agentKey, role } });
      return row!;
    };
    try {
      return tx ? await run(tx) : await this.db.transaction(run);
    } catch (e) {
      if (isUniqueViolation(e)) throw problems.conflict('ALREADY_EXISTS', `Task already has an active ${role}`);
      throw e;
    }
  }

  async release(taskId: string, role: AssignmentRole, by: Actor): Promise<void> {
    await this.db.transaction(async (tx) => {
      const released = await tx
        .update(assignments)
        .set({ active: false })
        .where(and(eq(assignments.taskId, taskId), eq(assignments.role, role), eq(assignments.active, true)))
        .returning({ id: assignments.id });
      if (released.length) {
        await this.audit.append(tx, { actor: by, action: 'task.unassigned', subject: { type: 'task', id: taskId }, data: { role } });
      }
    });
  }

  active(taskId: string): Promise<AssignmentRow[]> {
    return this.db
      .select()
      .from(assignments)
      .where(and(eq(assignments.taskId, taskId), eq(assignments.active, true)))
      .orderBy(asc(assignments.createdAt));
  }
}
