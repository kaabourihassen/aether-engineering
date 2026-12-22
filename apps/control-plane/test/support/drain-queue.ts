import type { Queue } from 'bullmq';
import { type GithubSyncJob, GithubSyncWorker } from '../../src/github/github-sync.worker.js';
import { GITHUB_SYNC_QUEUE } from '../../src/queue/queue.module.js';
import type { TestApp } from '../integration/harness.js';

/** Runs the waiting github-sync jobs in-process (background jobs are off in tests); returns how many ran. */
export async function drainGithubSync(t: TestApp): Promise<number> {
  const queue = t.app.get<Queue>(GITHUB_SYNC_QUEUE);
  const worker = t.app.get(GithubSyncWorker);
  let ran = 0;
  for (;;) {
    const jobs = await queue.getJobs(['waiting', 'delayed', 'prioritized']);
    if (!jobs.length) return ran;
    for (const job of jobs) {
      await job.remove();
      await worker.process(job.data as GithubSyncJob);
      ran++;
    }
  }
}

export async function waitingGithubSyncJobIds(t: TestApp): Promise<string[]> {
  const jobs = await t.app.get<Queue>(GITHUB_SYNC_QUEUE).getJobs(['waiting', 'delayed', 'prioritized']);
  return jobs.map((j) => String(j.id)).sort();
}
