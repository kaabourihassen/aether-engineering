import { Module } from '@nestjs/common';
import { GithubApp } from './github-app.js';
import { GithubController } from './github.controller.js';
import { GithubEventsWorker } from './github-events.worker.js';
import { WebhooksController } from './webhooks.controller.js';
import { InstallationsService } from './installations.service.js';

/** The GitHub integration (doc 03 §2 GithubModule): the only owner of the App key and installation tokens. */
@Module({
  controllers: [GithubController, WebhooksController],
  providers: [GithubApp, InstallationsService, GithubEventsWorker],
  exports: [GithubApp, InstallationsService],
})
export class GithubModule {}
