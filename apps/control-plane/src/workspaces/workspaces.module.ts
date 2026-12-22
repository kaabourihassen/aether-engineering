import { Module } from '@nestjs/common';
import { ExecutorClient } from './executor.client.js';
import { ReconciliationController } from './reconciliation.controller.js';
import { WorkspacesService } from './workspaces.service.js';

@Module({
  controllers: [ReconciliationController],
  providers: [WorkspacesService, ExecutorClient],
  exports: [WorkspacesService],
})
export class WorkspacesModule {}
