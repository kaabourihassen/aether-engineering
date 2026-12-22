import { Module } from '@nestjs/common';
import { WorkflowModule } from '../workflow/workflow.module.js';
import { WorkspacesModule } from '../workspaces/workspaces.module.js';
import { GithubModule } from './github.module.js';
import { PullRequestsService } from './pull-requests.service.js';

/** M4b (IN-79): pushes and pull requests of developer tasks on GitHub repositories. */
@Module({
  imports: [GithubModule, WorkspacesModule, WorkflowModule],
  providers: [PullRequestsService],
  exports: [PullRequestsService],
})
export class PullRequestsModule {}
