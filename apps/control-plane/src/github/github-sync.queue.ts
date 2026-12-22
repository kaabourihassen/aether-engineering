import { Inject, Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { GITHUB_SYNC_QUEUE } from '../queue/queue.module.js';

/** IN-82: the GitHub sync jobs. Job data never carries a token: the worker mints its own. */
export type GithubSyncJob = { kind: 'ensure'; taskId: string } | { kind: 'sync'; pullRequestId: string };

export function syncJobId(job: GithubSyncJob): string {
  // BullMQ refuses ':' in custom ids.
  return job.kind === 'ensure' ? `ensure-${job.taskId}` : `sync-${job.pullRequestId}`;
}

@Injectable()
export class GithubSyncQueue {
  constructor(@Inject(GITHUB_SYNC_QUEUE) private readonly queue: Queue) {}

  /**
   * A job with the same id still waiting or running makes this a no-op. One that failed for good is removed first:
   * BullMQ keeps failed jobs and would otherwise ignore every later add of the id (final review C1).
   */
  async add(job: GithubSyncJob): Promise<void> {
    const existing = await this.queue.getJob(syncJobId(job));
    if (existing && (await existing.isFailed())) await existing.remove();
    await this.queue.add(job.kind, job, {
      jobId: syncJobId(job), attempts: 10, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: 1000,
    });
  }
}
