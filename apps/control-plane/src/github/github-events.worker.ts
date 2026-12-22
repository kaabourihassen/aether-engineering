import { Inject, Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { Worker } from 'bullmq';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { AuditService } from '../audit/audit.service.js';
import { scrub } from '../common/redaction.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import { githubInstallations, repositories, webhookDeliveries, type WebhookStatus } from '../database/schema.js';
import { createRedis, QUEUES } from '../queue/queue.module.js';
import { GithubApp } from './github-app.js';
import { type InstallationPayload, InstallationsService } from './installations.service.js';

const ACTOR: Actor = { type: 'system', component: 'github-events' };

/**
 * IN-76: processes stored webhook deliveries from `github-events`. `installation` and `installation_repositories` have
 * consumers in M4a; every other event is kept and marked `ignored` until its consumer arrives (M4c).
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
      const status = await this.db.transaction((tx) => this.dispatch(tx, row.event, row.payload));
      await this.finish(deliveryId, status, null);
    } catch (err) {
      await this.finish(deliveryId, 'failed', scrub((err as Error).message).slice(0, 2000));
      throw err;
    }
  }

  private async dispatch(tx: Tx, event: string, payload: Record<string, unknown>): Promise<WebhookStatus> {
    const action = payload.action;
    const inst = payload.installation as InstallationPayload | undefined;
    if (event === 'installation' && inst) {
      const row = await this.installations.upsert(tx, inst);
      if (action === 'deleted' || action === 'suspend') {
        if (action === 'deleted') await tx.update(githubInstallations).set({ deletedAt: sql`now()` }).where(eq(githubInstallations.id, row.id));
        if (action === 'suspend' && !row.suspendedAt) await tx.update(githubInstallations).set({ suspendedAt: sql`now()` }).where(eq(githubInstallations.id, row.id));
        this.github.require().broker.forget(inst.id);
        await this.disableRepositories(tx, eq(repositories.installationId, row.id), 'repository.disabled', () => ({ reason: `installation_${String(action)}`, installationId: inst.id }));
      }
      return 'processed';
    }
    if (event === 'installation_repositories' && inst) {
      const row = await this.installations.upsert(tx, inst);
      const removed = ((payload.repositories_removed as { id: number }[] | undefined) ?? []).map((r) => r.id).filter((id) => typeof id === 'number');
      if (removed.length) {
        this.github.require().broker.forget(inst.id);
        await this.disableRepositories(
          tx, and(eq(repositories.installationId, row.id), inArray(repositories.githubRepoId, removed))!, 'repository.access_removed',
          (r) => ({ installationId: inst.id, githubRepoId: r.githubRepoId }),
        );
      }
      return 'processed';
    }
    return 'ignored';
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
