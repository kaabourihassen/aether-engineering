import { Inject, Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { Worker } from 'bullmq';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { AuditService } from '../audit/audit.service.js';
import { scrub } from '../common/redaction.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import { githubInstallations, pullRequests, repositories, webhookDeliveries, type WebhookStatus } from '../database/schema.js';
import { createRedis, QUEUES } from '../queue/queue.module.js';
import { GithubApp } from './github-app.js';
import { GithubSyncQueue } from './github-sync.queue.js';
import { type InstallationPayload, InstallationsService } from './installations.service.js';
import { PullRequestSyncService, snapshotOf } from './pull-request-sync.service.js';

const ACTOR: Actor = { type: 'system', component: 'github-events' };

/** Work a delivery leaves for after its transaction commits (pull request sync takes its own locks). */
type After = () => Promise<unknown>;
/** IN-84: pull_request actions that can change what Aether knows of a PR. */
const PR_ACTIONS = new Set(['synchronize', 'closed', 'reopened', 'edited', 'ready_for_review', 'converted_to_draft']);

/**
 * IN-76: processes stored webhook deliveries from `github-events`: `installation` and `installation_repositories`
 * (M4a; M4c blocks the tasks of repositories the App lost), and `pull_request`, `push` and `check_suite` for pull
 * requests Aether knows (M4c, IN-84). Every other event is kept and marked `ignored`.
 */
@Injectable()
export class GithubEventsWorker implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(GithubEventsWorker.name);
  private worker?: Worker;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DB) private readonly db: Db,
    private readonly installations: InstallationsService,
    private readonly audit: AuditService,
    private readonly github: GithubApp,
    private readonly sync: PullRequestSyncService,
    private readonly queue: GithubSyncQueue,
  ) {}

  onModuleInit(): void {
    if (!this.config.BACKGROUND_JOBS || !this.config.github) return;
    this.worker = new Worker(QUEUES.githubEvents, (job) => this.process((job.data as { deliveryId: string }).deliveryId), {
      connection: createRedis(this.config),
      concurrency: 4,
    });
    this.worker.on('failed', (job, err) => this.logger.warn(`github-events job ${job?.id} failed: ${scrub(err.message)}`));
  }

  async onApplicationShutdown(): Promise<void> {
    await this.worker?.close();
  }

  /** Processes one delivery; already processed or ignored deliveries are left alone. Errors are recorded and rethrown. */
  async process(deliveryId: string): Promise<void> {
    const [row] = await this.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.deliveryId, deliveryId));
    if (!row || row.status === 'processed' || row.status === 'ignored') return;
    try {
      const after: After[] = [];
      const status = await this.db.transaction((tx) => this.dispatch(tx, row.event, row.payload, after));
      for (const run of after) await run();
      await this.finish(deliveryId, status, null);
    } catch (err) {
      await this.finish(deliveryId, 'failed', scrub((err as Error).message).slice(0, 2000));
      throw err;
    }
  }

  private async dispatch(tx: Tx, event: string, payload: Record<string, unknown>, after: After[]): Promise<WebhookStatus> {
    const action = payload.action;
    const inst = payload.installation as InstallationPayload | undefined;
    if (event === 'installation' && inst) {
      const row = await this.installations.upsert(tx, inst);
      if (action === 'deleted' || action === 'suspend') {
        if (action === 'deleted') await tx.update(githubInstallations).set({ deletedAt: sql`now()` }).where(eq(githubInstallations.id, row.id));
        if (action === 'suspend' && !row.suspendedAt) await tx.update(githubInstallations).set({ suspendedAt: sql`now()` }).where(eq(githubInstallations.id, row.id));
        this.github.require().broker.forget(inst.id);
        await this.disableRepositories(tx, eq(repositories.installationId, row.id), 'repository.disabled', () => ({ reason: `installation_${String(action)}`, installationId: inst.id }));
        const ids = (await tx.select({ id: repositories.id }).from(repositories).where(eq(repositories.installationId, row.id))).map((r) => r.id);
        const reason = action === 'suspend'
          ? 'INSTALLATION_SUSPENDED: the GitHub App installation was suspended'
          : 'INSTALLATION_DELETED: the GitHub App was uninstalled';
        after.push(() => this.sync.blockTasksOfRepositories(ids, reason));
      }
      return 'processed';
    }
    if (event === 'installation_repositories' && inst) {
      const row = await this.installations.upsert(tx, inst);
      const removed = ((payload.repositories_removed as { id: number }[] | undefined) ?? []).map((r) => r.id).filter((id) => typeof id === 'number');
      if (removed.length) {
        this.github.require().broker.forget(inst.id);
        const where = and(eq(repositories.installationId, row.id), inArray(repositories.githubRepoId, removed))!;
        await this.disableRepositories(tx, where, 'repository.access_removed', (r) => ({ installationId: inst.id, githubRepoId: r.githubRepoId }));
        const ids = (await tx.select({ id: repositories.id }).from(repositories).where(where)).map((r) => r.id);
        after.push(() => this.sync.blockTasksOfRepositories(ids, 'REPO_ACCESS_REMOVED: the GitHub App no longer has access to the repository'));
      }
      return 'processed';
    }
    const repoId = (payload.repository as { id?: unknown } | undefined)?.id;
    if (typeof repoId !== 'number') return 'ignored';
    if (event === 'pull_request' && typeof action === 'string' && PR_ACTIONS.has(action)) {
      const pull = payload.pull_request as Parameters<typeof snapshotOf>[0] & { number: number };
      const [pr] = await this.prsOf(tx, repoId, eq(pullRequests.number, pull.number));
      if (!pr) return 'ignored';
      const closedBy = action === 'closed' ? ((payload.sender as { login?: string } | undefined)?.login ?? null) : null;
      after.push(() => this.sync.apply(pr.id, snapshotOf(pull, closedBy)));
      return 'processed';
    }
    if (event === 'push') {
      const ref = typeof payload.ref === 'string' ? payload.ref : '';
      if (!ref.startsWith('refs/heads/')) return 'ignored';
      const prs = await this.prsOf(tx, repoId, and(eq(pullRequests.headBranch, ref.slice('refs/heads/'.length)), eq(pullRequests.state, 'open'))!);
      if (!prs.length) return 'ignored';
      for (const pr of prs) after.push(() => this.queue.add({ kind: 'sync', pullRequestId: pr.id }));
      return 'processed';
    }
    if (event === 'check_suite' && action === 'completed') {
      const suite = payload.check_suite as Parameters<PullRequestSyncService['recordChecks']>[1][number];
      const prs = await this.prsOf(tx, repoId, and(eq(pullRequests.headSha, suite.head_sha), eq(pullRequests.state, 'open'))!);
      if (!prs.length) return 'ignored';
      for (const pr of prs) after.push(() => this.sync.recordChecks(pr.id, [suite]));
      return 'processed';
    }
    return 'ignored';
  }

  /** Pull requests Aether knows on the GitHub repository `githubRepoId`, narrowed by `where`. */
  private prsOf(tx: Tx, githubRepoId: number, where: ReturnType<typeof eq>) {
    return tx
      .select({ id: pullRequests.id })
      .from(pullRequests)
      .innerJoin(repositories, eq(repositories.id, pullRequests.repositoryId))
      .where(and(eq(repositories.githubRepoId, githubRepoId), where));
  }

  private async disableRepositories(
    tx: Tx, where: ReturnType<typeof eq>, action: string, data: (r: { githubRepoId: number | null }) => Record<string, unknown>,
  ): Promise<void> {
    const disabled = await tx
      .update(repositories)
      .set({ enabled: false, updatedAt: sql`now()`, version: sql`${repositories.version} + 1` })
      .where(and(where, eq(repositories.enabled, true)))
      .returning({ id: repositories.id, projectId: repositories.projectId, githubRepoId: repositories.githubRepoId });
    for (const r of disabled) {
      await this.audit.append(tx, { actor: ACTOR, action, projectId: r.projectId, subject: { type: 'repository', id: r.id }, data: data(r) });
    }
  }

  private async finish(deliveryId: string, status: WebhookStatus, error: string | null): Promise<void> {
    await this.db.update(webhookDeliveries).set({ status, error, processedAt: sql`now()` }).where(eq(webhookDeliveries.deliveryId, deliveryId));
  }
}
