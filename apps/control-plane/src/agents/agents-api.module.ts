import { Module } from '@nestjs/common';
import { RunsModule } from '../runs/runs.module.js';
import { AgentsController } from './agents.controller.js';
import { AgentsModule } from './agents.module.js';
import { PricesController } from './prices.controller.js';

/** HTTP surface for the registry; separate from AgentsModule because it also needs RunsService (which needs the registry). */
@Module({
  imports: [AgentsModule, RunsModule],
  controllers: [AgentsController, PricesController],
})
export class AgentsApiModule {}
