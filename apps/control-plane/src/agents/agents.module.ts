import { Module } from '@nestjs/common';
import { AgentRegistryService } from './agent-registry.service.js';
import { AssignmentsService } from './assignments.service.js';
import { PricingService } from './pricing.service.js';

@Module({
  providers: [AgentRegistryService, PricingService, AssignmentsService],
  exports: [AgentRegistryService, PricingService, AssignmentsService],
})
export class AgentsModule {}
