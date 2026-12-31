import { Module } from '@nestjs/common';
import { ApprovalsModule } from '../approvals/approvals.module.js';
import { WorkflowModule } from '../workflow/workflow.module.js';
import { WorkspacesModule } from '../workspaces/workspaces.module.js';
import { GithubEventsWorker } from './github-events.worker.js';
import { GithubModule } from './github.module.js';
import { PullRequestsController } from './pull-requests.controller.js';
import { GithubSyncQueue } from './github-sync.queue.js';
import { GithubSyncWorker } from './github-sync.worker.js';
import { PrPoller } from './pr-poller.js';
import { PullRequestMergeService } from './pull-request-merge.service.js';
import { PullRequestReviewsService } from './pull-request-reviews.service.js';
import { PullRequestSyncService } from './pull-request-sync.service.js';
import { PullRequestsService } from './pull-requests.service.js';

/** M4b (IN-79): pushes and pull requests of developer tasks on GitHub repositories; M4c (IN-82..IN-84) their sync. */
@Module({
  imports: [GithubModule, WorkspacesModule, WorkflowModule, ApprovalsModule],
  controllers: [PullRequestsController],
  providers: [PullRequestsService, PullRequestSyncService, GithubSyncQueue, GithubSyncWorker, PrPoller, GithubEventsWorker, PullRequestReviewsService, PullRequestMergeService],
  exports: [PullRequestsService, PullRequestSyncService, PullRequestReviewsService, GithubSyncQueue, GithubSyncWorker],
})
export class PullRequestsModule {}
