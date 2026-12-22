import { Inject, Injectable } from '@nestjs/common';
import { validatorFor } from '@aether/contracts';
import { and, eq, sql } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { AuditService } from '../audit/audit.service.js';
import { newId } from '../common/ids.js';
import { problems } from '../common/problem.js';
import { DB, type Db, type DbOrTx } from '../database/database.module.js';
import { isUniqueViolation } from '../database/pg-errors.js';
import { repositories, type RepositoryRow } from '../database/schema.js';
import { InstallationsService } from '../github/installations.service.js';
import { ProjectsService } from '../projects/projects.service.js';
import { cloneUrlProblem } from '../workspaces/branch.js';

export interface LocalRepositoryInput {
  fullName: string;
  defaultBranch: string;
  enabled: boolean;
  cloneUrl?: string;
  executionProfile?: Record<string, unknown>;
}

export interface GithubRepositoryInput {
  installationId: number;
  githubRepoId: number;
  executionProfile?: Record<string, unknown>;
}

export interface RepositoryPatch {
  executionProfile?: Record<string, unknown>;
  sensitivePaths?: string[];
  protectedBranches?: string[];
}

/** Repositories of a project (doc 03 §2 RepositoriesModule): local (IN-12) or connected from the GitHub App (IN-74). */
@Injectable()
export class RepositoriesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly projects: ProjectsService,
    private readonly installations: InstallationsService,
    private readonly audit: AuditService,
  ) {}

  connect(projectId: string, input: LocalRepositoryInput | GithubRepositoryInput, actor: Actor): Promise<RepositoryRow> {
    return 'installationId' in input ? this.connectGithub(projectId, input, actor) : this.registerLocal(projectId, input, actor);
  }

  async get(id: string, tx: DbOrTx = this.db): Promise<RepositoryRow> {
    const [row] = await tx.select().from(repositories).where(eq(repositories.id, id));
    if (!row) throw problems.notFound('Repository');
    return row;
  }

  async update(id: string, patch: RepositoryPatch, expectedVersion: number, actor: Actor): Promise<RepositoryRow> {
    const fields = Object.keys(patch).filter((k) => patch[k as keyof RepositoryPatch] !== undefined).sort();
    if (!fields.length) throw problems.validation([{ path: '', message: 'nothing to update' }]);
    return this.db.transaction(async (tx) => {
      const current = await this.get(id, tx);
      if (patch.executionProfile !== undefined) {
        if (!current.cloneUrl) throw problems.validation([{ path: 'executionProfile', message: 'the repository has no clone URL' }]);
        validateProfile(patch.executionProfile);
      }
      const [row] = await tx
        .update(repositories)
        .set({ ...patch, updatedAt: sql`now()`, version: sql`${repositories.version} + 1` })
        .where(and(eq(repositories.id, id), eq(repositories.version, expectedVersion)))
        .returning();
      if (!row) throw problems.conflict('VERSION_CONFLICT', `Repository is at version ${current.version}, not ${expectedVersion}`);
      await this.audit.append(tx, { actor, action: 'repository.updated', projectId: row.projectId, subject: { type: 'repository', id }, data: { fields } });
      return row;
    });
  }

  /** IN-74: the repository is read from GitHub with a metadata token limited to it; it starts disabled (IN-75). */
  private async connectGithub(projectId: string, input: GithubRepositoryInput, actor: Actor): Promise<RepositoryRow> {
    if (input.executionProfile !== undefined) validateProfile(input.executionProfile);
    await this.projects.get(projectId);
    const installation = await this.installations.ensure(input.installationId);
    if (installation.deletedAt || installation.suspendedAt) {
      throw problems.conflict('GUARD_FAILED', `GitHub installation ${input.installationId} is ${installation.deletedAt ? 'deleted' : 'suspended'}`);
    }
    const repo = await this.installations.repository(input.installationId, input.githubRepoId);
    try {
      return await this.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(repositories)
          .values({
            id: newId(), projectId, source: 'github', installationId: installation.id, githubRepoId: repo.githubRepoId,
            fullName: repo.fullName, defaultBranch: repo.defaultBranch, enabled: false,
            cloneUrl: `https://github.com/${repo.fullName}.git`, executionProfile: input.executionProfile ?? {},
          })
          .returning();
        await this.audit.append(tx, {
          actor, action: 'repository.connected', projectId, subject: { type: 'repository', id: row!.id },
          data: { source: 'github', fullName: repo.fullName, githubRepoId: repo.githubRepoId },
        });
        return row!;
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw problems.conflict('ALREADY_EXISTS', `Repository ${repo.fullName} is already connected to this project`);
      throw err;
    }
  }

  /** IN-12: a repository registered by hand. */
  private async registerLocal(projectId: string, input: LocalRepositoryInput, actor: Actor): Promise<RepositoryRow> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(input.fullName)) throw problems.validation([{ path: 'fullName', message: 'must be owner/name' }]);
    if (!input.defaultBranch?.trim()) throw problems.validation([{ path: 'defaultBranch', message: 'is required' }]);
    const execution = validateExecution(input);
    try {
      return await this.db.transaction(async (tx) => {
        await this.projects.get(projectId, tx);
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

/** IN-44: a source needs a valid execution profile; a repository without a source gets no workspaces. */
function validateExecution(input: { cloneUrl?: string; executionProfile?: Record<string, unknown> }) {
  if (input.cloneUrl === undefined) {
    if (input.executionProfile !== undefined) throw problems.validation([{ path: 'cloneUrl', message: 'is required with an executionProfile' }]);
    return {};
  }
  const problem = cloneUrlProblem(input.cloneUrl);
  if (problem) throw problems.validation([{ path: 'cloneUrl', message: problem }]);
  if (input.executionProfile === undefined) throw problems.validation([{ path: 'executionProfile', message: 'is required with a cloneUrl' }]);
  validateProfile(input.executionProfile);
  return { cloneUrl: input.cloneUrl, executionProfile: input.executionProfile };
}

function validateProfile(profile: Record<string, unknown>): void {
  const validate = validatorFor('ExecutionProfile');
  if (!validate(profile)) {
    throw problems.validation(
      (validate.errors ?? []).map((e) => ({ path: `executionProfile${e.instancePath.replace(/\//g, '.')}`, message: e.message ?? 'is invalid' })),
    );
  }
}
