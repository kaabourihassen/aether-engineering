import { Module } from '@nestjs/common';
import { ApprovalsModule } from '../approvals/approvals.module.js';
import { GithubModule } from '../github/github.module.js';
import { ProtectionReverifier } from './protection-reverifier.js';
import { ProjectsModule } from '../projects/projects.module.js';
import { RepositoriesController } from './repositories.controller.js';
import { RepositoriesService } from './repositories.service.js';

@Module({
  imports: [ProjectsModule, GithubModule, ApprovalsModule],
  controllers: [RepositoriesController],
  providers: [RepositoriesService, ProtectionReverifier],
  exports: [RepositoriesService],
})
export class RepositoriesModule {}
