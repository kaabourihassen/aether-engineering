import { Module } from '@nestjs/common';
import { ProjectsService, RequirementsService } from './projects.service.js';

@Module({
  providers: [ProjectsService, RequirementsService],
  exports: [ProjectsService, RequirementsService],
})
export class ProjectsModule {}
