import { Module } from '@nestjs/common';
import { AgentEvalsService } from './agent-evals.service.js';
import { AgentRegistryService } from './agent-registry.service.js';
import { AssignmentsService } from './assignments.service.js';
import { PricingService } from './pricing.service.js';

@Module({
  providers: [AgentRegistryService, PricingService, AssignmentsService, AgentEvalsService],
  exports: [AgentRegistryService, PricingService, AssignmentsService, AgentEvalsService],
})
export class AgentsModule {}
