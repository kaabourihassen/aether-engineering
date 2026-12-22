import { Inject, Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { Worker } from 'bullmq';
import { scrub } from '../common/redaction.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { createRedis, QUEUES } from '../queue/queue.module.js';
import type { GithubSyncJob } from './github-sync.queue.js';
import { PullRequestSyncService } from './pull-request-sync.service.js';
import { PullRequestsService } from './pull-requests.service.js';

export type { GithubSyncJob } from './github-sync.queue.js';

/**
 * IN-82: runs `github-sync` jobs outside any database transaction: the PR ensure (M4b, moved here from the outbox
 * relay, final review I-7) and the PR sync. A failure is rethrown so BullMQ retries it with backoff.
 */
@Injectable()
export class GithubSyncWorker implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(GithubSyncWorker.name);
  private worker?: Worker;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly prs: PullRequestsService,
    private readonly sync: PullRequestSyncService,
  ) {}

  onModuleInit(): void {
    if (!this.config.BACKGROUND_JOBS || !this.config.github) return;
    this.worker = new Worker(QUEUES.githubSync, (job) => this.process(job.data as GithubSyncJob), { connection: createRedis(this.config), concurrency: 4 });
    this.worker.on('failed', (job, err) => {
      this.logger.warn(`github-sync job ${job?.id} failed: ${scrub(err.message)}`);
      if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) void this.exhausted(job.data as GithubSyncJob, scrub(err.message)).catch(() => undefined);
    });
  }

  async onApplicationShutdown(): Promise<void> {
    await this.worker?.close();
  }

  /**
   * A job out of attempts (final review C1): an ensure blocks its task, as the outbox's endless retry no longer
   * stands behind it; a sync waits for the next poll, which adds the id again.
   */
  async exhausted(job: GithubSyncJob, message: string): Promise<void> {
    if (job.kind === 'ensure') await this.prs.giveUp(job.taskId, message);
  }

  /** Handlers for job kinds owned by modules that depend on this one (M5a: `review`, `review-post`). */
  private readonly handlers = new Map<GithubSyncJob['kind'], (job: GithubSyncJob) => Promise<unknown>>();

  handle<K extends GithubSyncJob['kind']>(kind: K, handler: (job: Extract<GithubSyncJob, { kind: K }>) => Promise<unknown>): void {
    this.handlers.set(kind, handler as (job: GithubSyncJob) => Promise<unknown>);
  }

  async process(job: GithubSyncJob): Promise<void> {
    switch (job.kind) {
      case 'ensure':
        return this.prs.ensure(job.taskId);
      case 'sync':
        return this.sync.poll(job.pullRequestId);
      default: {
        const handler = this.handlers.get(job.kind);
        if (!handler) throw new Error(`no handler for github-sync job ${job.kind}`);
        await handler(job);
      }
    }
  }
}
