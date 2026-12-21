import { Module } from '@nestjs/common';
import { ExecutorClient } from './executor.client.js';
import { WorkspacesService } from './workspaces.service.js';

@Module({
  providers: [WorkspacesService, ExecutorClient],
  exports: [WorkspacesService],
})
export class WorkspacesModule {}
