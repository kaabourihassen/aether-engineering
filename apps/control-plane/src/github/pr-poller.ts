import { Inject, Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { GithubSyncQueue } from './github-sync.queue.js';
import { PullRequestSyncService } from './pull-request-sync.service.js';

/** IN-84: every GITHUB_SYNC_INTERVAL_MS (60 s), a sync job for each open pull request; works with webhooks off. */
@Injectable()
export class PrPoller implements OnModuleInit, OnApplicationShutdown {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly sync: PullRequestSyncService,
    private readonly queue: GithubSyncQueue,
  ) {}

  onModuleInit(): void {
    if (!this.config.BACKGROUND_JOBS || !this.config.github) return;
    this.timer = setInterval(() => void this.guarded(), this.config.GITHUB_SYNC_INTERVAL_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Adds one sync job per pollable pull request (a job still waiting is not added twice); returns how many. */
  async tick(): Promise<number> {
    const ids = await this.sync.pollable();
    for (const pullRequestId of ids) await this.queue.add({ kind: 'sync', pullRequestId });
    return ids.length;
  }

  private async guarded(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.tick();
    } catch {
      // the next tick retries; a job's own failure is retried by BullMQ
    } finally {
      this.running = false;
    }
  }
}
