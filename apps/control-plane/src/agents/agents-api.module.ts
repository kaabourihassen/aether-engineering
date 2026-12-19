import { Module } from '@nestjs/common';
import { RunsModule } from '../runs/runs.module.js';
import { AgentsController } from './agents.controller.js';
import { AgentsModule } from './agents.module.js';

/** HTTP surface for the registry; separate from AgentsModule because it also needs RunsService (which needs the registry). */
@Module({
  imports: [AgentsModule, RunsModule],
  controllers: [AgentsController],
})
export class AgentsApiModule {}
