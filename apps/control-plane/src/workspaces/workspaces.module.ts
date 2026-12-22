import { Module } from '@nestjs/common';
import { GithubModule } from '../github/github.module.js';
import { ExecutorClient } from './executor.client.js';
import { ReconciliationController } from './reconciliation.controller.js';
import { WorkspacesService } from './workspaces.service.js';

@Module({
  imports: [GithubModule],
  controllers: [ReconciliationController],
  providers: [WorkspacesService, ExecutorClient],
  exports: [WorkspacesService, ExecutorClient],
})
export class WorkspacesModule {}
