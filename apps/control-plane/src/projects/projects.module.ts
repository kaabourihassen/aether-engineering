import { Module } from '@nestjs/common';
import { ProjectsController } from './projects.controller.js';
import { ProjectsService, RequirementsService } from './projects.service.js';

@Module({
  controllers: [ProjectsController],
  providers: [ProjectsService, RequirementsService],
  exports: [ProjectsService, RequirementsService],
})
export class ProjectsModule {}
