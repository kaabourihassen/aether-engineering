import { Module } from '@nestjs/common';
import { ReaperService } from './reaper.service.js';
import { RunsController, RunsInternalController } from './runs.controller.js';
import { RunsService } from './runs.service.js';

@Module({
  controllers: [RunsController, RunsInternalController],
  providers: [RunsService, ReaperService],
  exports: [RunsService, ReaperService],
})
export class RunsModule {}
