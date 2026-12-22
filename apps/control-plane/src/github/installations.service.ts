import { Inject, Injectable } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { newId } from '../common/ids.js';
import { problems } from '../common/problem.js';
import { DB, type Db, type DbOrTx } from '../database/database.module.js';
import { githubInstallations, type GithubInstallationRow } from '../database/schema.js';
import { GithubApp, githubProblem } from './github-app.js';
import { assessProtection, type ClassicProtection, type ProtectionAssessment, type RulesetInfo } from './branch-protection.js';
import { GithubError } from './github.client.js';

/** The `installation` object GitHub sends in API answers and webhooks. */
export interface InstallationPayload {
  id: number;
  account: { login: string; type: string } | null;
  permissions?: Record<string, string>;
  events?: string[];
  repository_selection?: string;
  suspended_at?: string | null;
}

export interface DiscoveredRepository {
  githubRepoId: number;
  fullName: string;
  defaultBranch: string;
  private: boolean;
}

interface ApiRepository {
  id: number;
  full_name: string;
  default_branch: string;
  private: boolean;
}

/** GitHub App installations (IN-74): synced from the App on demand and from `installation` webhooks. */
@Injectable()
export class InstallationsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly github: GithubApp,
  ) {}

  /** Upserts every installation the App can see (an App JWT call). */
  async sync(): Promise<GithubInstallationRow[]> {
    const { client } = this.github.require();
    let list: InstallationPayload[];
    try {
      list = (await client.request<InstallationPayload[]>('GET', '/app/installations?per_page=100', { auth: 'app' })).data;
    } catch (err) {
      throw githubProblem(err, 'GitHub installations');
    }
    return this.db.transaction(async (tx) => {
      const rows: GithubInstallationRow[] = [];
      for (const inst of list) rows.push(await this.upsert(tx, inst));
      return rows;
    });
  }

  async upsert(tx: DbOrTx, inst: InstallationPayload): Promise<GithubInstallationRow> {
    const values = {
      accountLogin: inst.account?.login ?? 'unknown',
      accountType: inst.account?.type ?? 'unknown',
      permissions: inst.permissions ?? {},
      events: inst.events ?? [],
      repositorySelection: inst.repository_selection ?? null,
      suspendedAt: inst.suspended_at ? new Date(inst.suspended_at) : null,
    };
    const [row] = await tx
      .insert(githubInstallations)
      .values({ id: newId(), installationId: inst.id, ...values })
      .onConflictDoUpdate({ target: githubInstallations.installationId, set: { ...values, deletedAt: null, updatedAt: sql`now()` } })
      .returning();
    return row!;
  }

  /** The installation's row, fetched from GitHub and stored when it is not known yet. */
  async ensure(installationId: number): Promise<GithubInstallationRow> {
    const [known] = await this.db.select().from(githubInstallations).where(eq(githubInstallations.installationId, installationId));
    if (known) return known;
    const { client } = this.github.require();
    try {
      const { data } = await client.request<InstallationPayload>('GET', `/app/installations/${installationId}`, { auth: 'app', installationId });
      return await this.upsert(this.db, data);
    } catch (err) {
      throw githubProblem(err, `GitHub installation ${installationId}`);
    }
  }

  /** The repositories the installation can access, read with a metadata-only token for the whole installation. */
  async repositories(installationId: number): Promise<DiscoveredRepository[]> {
    const { client, broker } = this.github.require();
    await this.ensure(installationId);
    try {
      const token = await broker.token({ installationId, repositoryIds: [], permissions: { metadata: 'read' } });
      const { data } = await client.request<{ repositories: ApiRepository[] }>('GET', '/installation/repositories?per_page=100', { auth: { token }, installationId });
      return data.repositories.map(discovered);
    } catch (err) {
      throw githubProblem(err, `GitHub installation ${installationId}`);
    }
  }

  /** One repository, read with a metadata-only token limited to it; 404 when the installation cannot see it. */
  async repository(installationId: number, githubRepoId: number): Promise<DiscoveredRepository> {
    const { client, broker } = this.github.require();
    try {
      const token = await broker.token({ installationId, repositoryIds: [githubRepoId], permissions: { metadata: 'read' } });
      const { data } = await client.request<ApiRepository>('GET', `/repositories/${githubRepoId}`, { auth: { token }, installationId });
      return discovered(data);
    } catch (err) {
      // GitHub refuses to mint a token for a repository the installation cannot access (422).
      if (err instanceof GithubError && err.status === 422) throw problems.notFound(`GitHub repository ${githubRepoId}`);
      throw githubProblem(err, `GitHub repository ${githubRepoId}`);
    }
  }

  /**
   * IN-75: reads the default branch's rulesets (Metadata read) and, only when the installation was granted
   * Administration read, its classic protection, with a token limited to the repository. GitHub failures throw.
   */
  async protection(installation: GithubInstallationRow, repo: { githubRepoId: number; fullName: string; branch: string }): Promise<ProtectionAssessment> {
    const { client, broker } = this.github.require();
    const installationId = installation.installationId;
    const canReadAdmin = installation.permissions.administration !== undefined;
    try {
      const token = await broker.token({
        installationId, repositoryIds: [repo.githubRepoId], permissions: { metadata: 'read', ...(canReadAdmin ? { administration: 'read' as const } : {}) },
      });
      const branch = encodeURIComponent(repo.branch);
      const rules = (await client.request<unknown[]>('GET', `/repos/${repo.fullName}/rules/branches/${branch}`, { auth: { token }, installationId })).data;
      let classic: ClassicProtection = 'forbidden';
      if (canReadAdmin) {
        classic = await client
          .request<Record<string, unknown>>('GET', `/repos/${repo.fullName}/branches/${branch}/protection`, { auth: { token }, installationId })
          .then((r) => r.data)
          .catch((err: unknown) => {
            if (err instanceof GithubError && err.code === 'NOT_FOUND') return null;
            if (err instanceof GithubError && err.code === 'FORBIDDEN') return 'forbidden' as const;
            throw err;
          });
      }
      // IN-80: each pull_request rule's ruleset says whether the App itself may bypass it.
      const rulesets: Record<number, RulesetInfo> = {};
      for (const id of new Set((Array.isArray(rules) ? rules : []).flatMap((r) => (isPrRule(r) && typeof r.ruleset_id === 'number' ? [r.ruleset_id] : [])))) {
        rulesets[id] = (await client.request<RulesetInfo>('GET', `/repos/${repo.fullName}/rulesets/${id}`, { auth: { token }, installationId })).data;
      }
      return assessProtection({ rules: Array.isArray(rules) ? rules : null, classic, rulesets });
    } catch (err) {
      throw githubProblem(err, `GitHub repository ${repo.fullName}`);
    }
  }

  async byId(id: string): Promise<GithubInstallationRow> {
    const [row] = await this.db.select().from(githubInstallations).where(eq(githubInstallations.id, id));
    if (!row) throw problems.notFound('GitHub installation');
    return row;
  }
}

function discovered(r: ApiRepository): DiscoveredRepository {
  return { githubRepoId: r.id, fullName: r.full_name, defaultBranch: r.default_branch, private: r.private };
}

function isPrRule(r: unknown): r is { type: 'pull_request'; ruleset_id?: unknown } {
  return typeof r === 'object' && r !== null && (r as { type?: unknown }).type === 'pull_request';
}
