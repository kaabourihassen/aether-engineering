import { Inject, Injectable } from '@nestjs/common';
import { validatorFor } from '@aether/contracts';
import { eq, sql } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { AuditService } from '../audit/audit.service.js';
import { newId } from '../common/ids.js';
import { problems } from '../common/problem.js';
import { DB, type Db, type DbOrTx } from '../database/database.module.js';
import { isUniqueViolation } from '../database/pg-errors.js';
import { cloneUrlProblem } from '../workspaces/branch.js';
import {
  type ProjectRow,
  projects,
  repositories,
  type RepositoryRow,
  requirementDocuments,
  type RequirementDocumentRow,
} from '../database/schema.js';

export const PROJECT_KEY = /^[A-Z][A-Z0-9]{1,9}$/;

const actorUserId = (actor: Actor): string => {
  if (actor.type !== 'human') throw problems.forbidden('Only a human user can do this');
  return actor.userId;
};

@Injectable()
export class ProjectsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  async create(input: { key: string; name: string; description?: string }, actor: Actor): Promise<ProjectRow> {
    const errors = [];
    if (!PROJECT_KEY.test(input.key)) errors.push({ path: 'key', message: 'must match ^[A-Z][A-Z0-9]{1,9}$' });
    if (!input.name?.trim()) errors.push({ path: 'name', message: 'is required' });
    if (errors.length) throw problems.validation(errors);
    const createdBy = actorUserId(actor);
    try {
      return await this.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(projects)
          .values({ id: newId(), key: input.key, name: input.name.trim(), description: input.description ?? null, createdBy })
          .returning();
        await this.audit.append(tx, { actor, action: 'project.created', projectId: row!.id, subject: { type: 'project', id: row!.id }, data: { key: row!.key } });
        return row!;
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw problems.conflict('ALREADY_EXISTS', `Project key ${input.key} is already used`);
      throw err;
    }
  }

  async get(id: string, tx: DbOrTx = this.db): Promise<ProjectRow> {
    const [row] = await tx.select().from(projects).where(eq(projects.id, id));
    if (!row) throw problems.notFound('Project');
    return row;
  }

  async list(): Promise<ProjectRow[]> {
    return this.db.select().from(projects).orderBy(projects.key);
  }

  /** IN-12: until the GitHub App arrives (M4) the PO registers repositories by hand. */
  async registerRepository(
    projectId: string,
    input: { fullName: string; defaultBranch: string; enabled: boolean; cloneUrl?: string; executionProfile?: Record<string, unknown> },
    actor: Actor,
  ): Promise<RepositoryRow> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(input.fullName)) throw problems.validation([{ path: 'fullName', message: 'must be owner/name' }]);
    if (!input.defaultBranch?.trim()) throw problems.validation([{ path: 'defaultBranch', message: 'is required' }]);
    const execution = validateExecution(input);
    try {
      return await this.db.transaction(async (tx) => {
        await this.get(projectId, tx);
        const [row] = await tx
          .insert(repositories)
          .values({ id: newId(), projectId, fullName: input.fullName, defaultBranch: input.defaultBranch.trim(), enabled: input.enabled, ...execution })
          .returning();
        await this.audit.append(tx, {
          actor, action: 'repository.registered', projectId, subject: { type: 'repository', id: row!.id },
          data: { fullName: row!.fullName, enabled: row!.enabled, cloneUrl: row!.cloneUrl },
        });
        return row!;
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw problems.conflict('ALREADY_EXISTS', `Repository ${input.fullName} is already registered`);
      throw err;
    }
  }
}

@Injectable()
export class RequirementsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly projects: ProjectsService,
    private readonly audit: AuditService,
  ) {}

  /** Creates the next revision (max + 1). The project row lock serialises concurrent drafts. */
  async createDraft(projectId: string, input: { title: string; bodyMd: string }, actor: Actor): Promise<RequirementDocumentRow> {
    if (!input.title?.trim() || !input.bodyMd?.trim()) {
      throw problems.validation([{ path: input.title?.trim() ? 'bodyMd' : 'title', message: 'is required' }]);
    }
    const createdBy = actorUserId(actor);
    return this.db.transaction(async (tx) => {
      await this.projects.get(projectId, tx);
      await tx.execute(sql`SELECT 1 FROM projects WHERE id = ${projectId} FOR UPDATE`);
      const [{ next }] = (await tx
        .select({ next: sql<number>`coalesce(max(${requirementDocuments.revision}), 0) + 1` })
        .from(requirementDocuments)
        .where(eq(requirementDocuments.projectId, projectId))) as [{ next: number }];
      const [row] = await tx
        .insert(requirementDocuments)
        .values({ id: newId(), projectId, revision: Number(next), title: input.title.trim(), bodyMd: input.bodyMd, status: 'draft', createdBy })
        .returning();
      await this.audit.append(tx, {
        actor, action: 'requirements.draft_created', projectId, subject: { type: 'requirement_document', id: row!.id },
        data: { revision: row!.revision },
      });
      return row!;
    });
  }

  async list(projectId: string): Promise<RequirementDocumentRow[]> {
    await this.projects.get(projectId);
    return this.db.select().from(requirementDocuments).where(eq(requirementDocuments.projectId, projectId)).orderBy(requirementDocuments.revision);
  }
}

/** IN-44: a source needs a valid execution profile; a repository without a source gets no workspaces. */
function validateExecution(input: { cloneUrl?: string; executionProfile?: Record<string, unknown> }) {
  if (input.cloneUrl === undefined) {
    if (input.executionProfile !== undefined) throw problems.validation([{ path: 'cloneUrl', message: 'is required with an executionProfile' }]);
    return {};
  }
  const problem = cloneUrlProblem(input.cloneUrl);
  if (problem) throw problems.validation([{ path: 'cloneUrl', message: problem }]);
  if (input.executionProfile === undefined) throw problems.validation([{ path: 'executionProfile', message: 'is required with a cloneUrl' }]);
  const validate = validatorFor('ExecutionProfile');
  if (!validate(input.executionProfile)) {
    throw problems.validation(
      (validate.errors ?? []).map((e) => ({ path: `executionProfile${e.instancePath.replace(/\//g, '.')}`, message: e.message ?? 'is invalid' })),
    );
  }
  return { cloneUrl: input.cloneUrl, executionProfile: input.executionProfile };
}
