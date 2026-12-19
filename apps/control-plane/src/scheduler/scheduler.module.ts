import { Module } from '@nestjs/common';
import { AgentsModule } from '../agents/agents.module.js';
import { WorkflowModule } from '../workflow/workflow.module.js';
import { SchedulerService } from './scheduler.service.js';

@Module({ imports: [AgentsModule, WorkflowModule], providers: [SchedulerService], exports: [SchedulerService] })
export class SchedulerModule {}
