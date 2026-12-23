import { WorkflowModule } from '../workflow/workflow.module.js';
import { Module } from '@nestjs/common';
import { AgentsModule } from '../agents/agents.module.js';
import { HealthModule } from '../health/health.module.js';
import { ProjectControlsController } from './project-controls.controller.js';
import { ReaperService } from './reaper.service.js';
import { RevocationsController } from './revocations.js';
import { RunsController, RunsInternalController } from './runs.controller.js';
import { RunsService } from './runs.service.js';

@Module({
  imports: [AgentsModule, HealthModule, WorkflowModule],
  controllers: [RunsController, RunsInternalController, RevocationsController, ProjectControlsController],
  providers: [RunsService, ReaperService],
  exports: [RunsService, ReaperService],
})
export class RunsModule {}
