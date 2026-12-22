import { Module } from '@nestjs/common';
import { GithubModule } from '../github/github.module.js';
import { ProjectsModule } from '../projects/projects.module.js';
import { RepositoriesController } from './repositories.controller.js';
import { RepositoriesService } from './repositories.service.js';

@Module({
  imports: [ProjectsModule, GithubModule],
  controllers: [RepositoriesController],
  providers: [RepositoriesService],
  exports: [RepositoriesService],
})
export class RepositoriesModule {}
