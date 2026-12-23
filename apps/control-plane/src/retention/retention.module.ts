import { Module } from '@nestjs/common';
import { WorkspacesModule } from '../workspaces/workspaces.module.js';
import { RetentionJob } from './retention.job.js';
import { SecretChecksService } from './secret-checks.service.js';

@Module({ imports: [WorkspacesModule], providers: [RetentionJob, SecretChecksService] })
export class RetentionModule {}
