import { Inject, Injectable, Logger } from '@nestjs/common';
import { WorkflowHooks } from '../workflow/policy-hooks.js';
import { validatorFor } from '@aether/contracts';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { ApprovalsService } from '../approvals/approvals.service.js';
import type { Actor } from '../audit/audit-hash.js';
import { AuditService } from '../audit/audit.service.js';
import { newId } from '../common/ids.js';
import { problems } from '../common/problem.js';
import { DB, type Db, type DbOrTx, type Tx } from '../database/database.module.js';
import { isUniqueViolation } from '../database/pg-errors.js';
import { approvals, repositories, type RepositoryRow } from '../database/schema.js';
import type { ProtectionAssessment } from '../github/branch-protection.js';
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
    private readonly approvals: ApprovalsService,
    private readonly hooks: WorkflowHooks,
  ) {}

  private readonly logger = new Logger(RepositoriesService.name);

  connect(projectId: string, input: LocalRepositoryInput | GithubRepositoryInput, actor: Actor): Promise<RepositoryRow> {
    return 'installationId' in input ? this.connectGithub(projectId, input, actor) : this.registerLocal(projectId, input, actor);
  }

  /** M6c: the project's repositories (404 for an unknown project). */
  async listForProject(projectId: string): Promise<RepositoryRow[]> {
    await this.projects.get(projectId);
    return this.db.select().from(repositories).where(eq(repositories.projectId, projectId)).orderBy(asc(repositories.fullName), asc(repositories.id));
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
      await this.hooks.repositoryUpdated(tx, row, fields);
      return row;
    });
  }

  /**
   * IN-75: a GitHub repository is enabled only when its default branch is protected, or with an approved
   * `sensitive_operation` override for it. A refusal answers 409 GUARD_FAILED with the reasons and the id of a pending
   * override approval (created once, then reused). GitHub is read before any change: a failure changes nothing.
   */
  async enable(id: string, input: { overrideApprovalId?: string }, actor: Actor): Promise<RepositoryRow> {
    const repo = await this.get(id);
    if (repo.source === 'local') {
      return this.db.transaction(async (tx) => {
        const current = await this.lock(tx, id);
        if (current.enabled) return current;
        const row = await this.setEnabled(tx, id, { enabled: true });
        await this.audit.append(tx, { actor, action: 'repository.enabled', projectId: row.projectId, subject: { type: 'repository', id }, data: { source: 'local' } });
        await this.hooks.repositoryEnabled(tx, row);
        return row;
      });
    }
    const check = await this.check(repo);
    const outcome = await this.db.transaction(async (tx): Promise<{ row: RepositoryRow } | { approvalId: string }> => {
      const current = await this.lock(tx, id);
      let overrideApprovalId: string | null = null;
      if (!check.protected) {
        // IN-143: the dashboard enables again without the id once the PO approved the override: use that approval.
        const approved = input.overrideApprovalId ?? (await this.approvedOverride(tx, id));
        if (!approved) {
          await this.recordCheck(tx, id, check);
          return { approvalId: await this.pendingOverride(tx, current, check, actor) };
        }
        await this.assertOverride(tx, id, approved);
        overrideApprovalId = approved;
      }
      const row = await this.setEnabled(tx, id, { enabled: true, check, overrideApprovalId });
      await this.audit.append(tx, {
        actor, action: 'repository.enabled', projectId: row.projectId, subject: { type: 'repository', id },
        data: { source: 'github', protected: check.protected, findings: check.findings, overrideApprovalId },
      });
      if (!current.enabled) await this.hooks.repositoryEnabled(tx, row);
      return { row };
    });
    if ('row' in outcome) return outcome.row;
    // The approval was committed with the refusal's transaction; the 409 tells the PO which one to decide.
    throw problems.conflict('GUARD_FAILED', `The default branch of ${repo.fullName} is not protected`, { reasons: check.findings, approvalId: outcome.approvalId });
  }

  async disable(id: string, actor: Actor, action = 'repository.disabled', data: Record<string, unknown> = {}): Promise<RepositoryRow> {
    return this.db.transaction(async (tx) => {
      const current = await this.lock(tx, id);
      if (!current.enabled) return current;
      const row = await this.setEnabled(tx, id, { enabled: false });
      await this.audit.append(tx, { actor, action, projectId: row.projectId, subject: { type: 'repository', id }, data });
      return row;
    });
  }

  /** Re-checks a GitHub repository's protection; an enabled one that lost it without an override is disabled. */
  async verify(id: string, actor: Actor): Promise<RepositoryRow> {
    const repo = await this.get(id);
    if (repo.source !== 'github') throw problems.conflict('GUARD_FAILED', 'A local repository has no GitHub branch protection to verify');
    const check = await this.check(repo);
    const row = await this.db.transaction(async (tx) => {
      await this.lock(tx, id);
      const updated = await this.recordCheck(tx, id, check);
      await this.audit.append(tx, { actor, action: 'repository.verified', projectId: updated.projectId, subject: { type: 'repository', id }, data: { protected: check.protected, findings: check.findings } });
      return updated;
    });
    if (row.enabled && !check.protected && !row.protectionOverrideApprovalId) {
      this.logger.warn(`repository ${row.fullName} lost its branch protection; disabling it`);
      return this.disable(id, { type: 'system', component: 'protection-verifier' }, 'repository.protection_lost', { findings: check.findings });
    }
    return row;
  }

  /** IN-75 daily re-verify of every enabled GitHub repository; a GitHub failure skips that repository until next time. */
  async reverifyAll(): Promise<void> {
    const enabled = await this.db.select({ id: repositories.id }).from(repositories).where(and(eq(repositories.source, 'github'), eq(repositories.enabled, true)));
    for (const { id } of enabled) {
      try {
        await this.verify(id, { type: 'system', component: 'protection-verifier' });
      } catch (err) {
        this.logger.warn(`re-verifying repository ${id} failed: ${(err as Error).message}`);
      }
    }
  }

  private async check(repo: RepositoryRow): Promise<ProtectionAssessment> {
    if (!repo.installationId || !repo.githubRepoId) throw problems.conflict('GUARD_FAILED', 'The repository is not linked to a GitHub installation');
    const installation = await this.installations.byId(repo.installationId);
    if (installation.deletedAt || installation.suspendedAt) throw problems.conflict('GUARD_FAILED', 'The GitHub installation is suspended or deleted');
    return this.installations.protection(installation, { githubRepoId: repo.githubRepoId, fullName: repo.fullName, branch: repo.defaultBranch });
  }

  private async lock(tx: DbOrTx, id: string): Promise<RepositoryRow> {
    const [row] = await tx.select().from(repositories).where(eq(repositories.id, id)).for('update');
    if (!row) throw problems.notFound('Repository');
    return row;
  }

  private async setEnabled(tx: DbOrTx, id: string, s: { enabled: boolean; check?: ProtectionAssessment; overrideApprovalId?: string | null }): Promise<RepositoryRow> {
    const [row] = await tx
      .update(repositories)
      .set({
        enabled: s.enabled,
        ...(s.check ? protectionColumns(s.check) : {}),
        ...(s.overrideApprovalId !== undefined ? { protectionOverrideApprovalId: s.overrideApprovalId } : {}),
        updatedAt: sql`now()`, version: sql`${repositories.version} + 1`,
      })
      .where(eq(repositories.id, id))
      .returning();
    return row!;
  }

  private async recordCheck(tx: DbOrTx, id: string, check: ProtectionAssessment): Promise<RepositoryRow> {
    const [row] = await tx.update(repositories).set({ ...protectionColumns(check), updatedAt: sql`now()` }).where(eq(repositories.id, id)).returning();
    return row!;
  }

  /** The pending override approval for this repository, created on the first refusal and reused afterwards. */
  private async pendingOverride(tx: Tx, repo: RepositoryRow, check: ProtectionAssessment, actor: Actor): Promise<string> {
    const [pending] = await tx
      .select({ id: approvals.id })
      .from(approvals)
      .where(and(eq(approvals.kind, 'sensitive_operation'), eq(approvals.subjectType, 'repository'), eq(approvals.subjectId, repo.id), eq(approvals.status, 'pending'), sql`${approvals.details}->>'reason' = 'branch_protection_override'`));
    if (pending) return pending.id;
    const approval = await this.approvals.request(tx, {
      projectId: repo.projectId, kind: 'sensitive_operation', subjectType: 'repository', subjectId: repo.id,
      summary: `Enable ${repo.fullName} without verified branch protection on ${repo.defaultBranch}`,
      details: { reason: 'branch_protection_override', fullName: repo.fullName, branch: repo.defaultBranch, findings: check.findings },
      requestedBy: actor,
    });
    return approval.id;
  }

  /** The latest approved branch-protection override of this repository, if any. */
  private async approvedOverride(tx: DbOrTx, repositoryId: string): Promise<string | undefined> {
    const [a] = await tx
      .select({ id: approvals.id })
      .from(approvals)
      .where(and(
        eq(approvals.kind, 'sensitive_operation'), eq(approvals.subjectType, 'repository'), eq(approvals.subjectId, repositoryId), eq(approvals.status, 'approved'),
        sql`${approvals.details}->>'reason' = 'branch_protection_override'`,
      ))
      .orderBy(desc(approvals.decidedAt))
      .limit(1);
    return a?.id;
  }

  private async assertOverride(tx: DbOrTx, repositoryId: string, approvalId: string): Promise<void> {
    const [a] = await tx.select().from(approvals).where(eq(approvals.id, approvalId));
    const valid = a && a.kind === 'sensitive_operation' && a.subjectType === 'repository' && a.subjectId === repositoryId && a.status === 'approved'
      && (a.details).reason === 'branch_protection_override';
    if (!valid) throw problems.conflict('GUARD_FAILED', 'overrideApprovalId is not an approved branch-protection override for this repository');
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
        if (row!.enabled) await this.hooks.repositoryEnabled(tx, row!);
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

function protectionColumns(check: ProtectionAssessment) {
  const now = new Date();
  return {
    protection: { protected: check.protected, findings: check.findings, checkedAt: now.toISOString() },
    ...(check.protected ? { branchProtectionVerifiedAt: now } : {}),
  };
}

function validateProfile(profile: Record<string, unknown>): void {
  const validate = validatorFor('ExecutionProfile');
  if (!validate(profile)) {
    throw problems.validation(
      (validate.errors ?? []).map((e) => ({ path: `executionProfile${e.instancePath.replace(/\//g, '.')}`, message: e.message ?? 'is invalid' })),
    );
  }
}
