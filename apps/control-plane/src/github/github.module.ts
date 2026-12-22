import { Module } from '@nestjs/common';
import { GithubApp } from './github-app.js';
import { GithubController } from './github.controller.js';
import { WebhooksController } from './webhooks.controller.js';
import { InstallationsService } from './installations.service.js';

/**
 * The GitHub integration (doc 03 §2 GithubModule): the only owner of the App key and installation tokens. Its webhook
 * deliveries are processed by GithubEventsWorker, in PullRequestsModule since M4c (they move tasks).
 */
@Module({
  controllers: [GithubController, WebhooksController],
  providers: [GithubApp, InstallationsService],
  exports: [GithubApp, InstallationsService],
})
export class GithubModule {}
