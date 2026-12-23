import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module.js';
import { WorkflowModule } from '../workflow/workflow.module.js';
import { WorkspacesModule } from '../workspaces/workspaces.module.js';
import { TasksController } from './tasks.controller.js';
import { TasksService } from './tasks.service.js';
import { TimelineController } from './timeline.controller.js';
import { TimelineService } from './timeline.service.js';

@Module({
  imports: [ProjectsModule, WorkflowModule, WorkspacesModule],
  controllers: [TasksController, TimelineController],
  providers: [TasksService, TimelineService],
  exports: [TasksService],
})
export class TasksModule {}
