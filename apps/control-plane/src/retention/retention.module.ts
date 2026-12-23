import { Module } from '@nestjs/common';
import { WorkspacesModule } from '../workspaces/workspaces.module.js';
import { RetentionJob } from './retention.job.js';

@Module({ imports: [WorkspacesModule], providers: [RetentionJob] })
export class RetentionModule {}
