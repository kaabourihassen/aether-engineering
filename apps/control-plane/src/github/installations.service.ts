import { Inject, Injectable } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { newId } from '../common/ids.js';
import { problems } from '../common/problem.js';
import { DB, type Db, type DbOrTx } from '../database/database.module.js';
import { githubInstallations, type GithubInstallationRow } from '../database/schema.js';
import { GithubApp, githubProblem } from './github-app.js';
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
}

function discovered(r: ApiRepository): DiscoveredRepository {
  return { githubRepoId: r.id, fullName: r.full_name, defaultBranch: r.default_branch, private: r.private };
}
