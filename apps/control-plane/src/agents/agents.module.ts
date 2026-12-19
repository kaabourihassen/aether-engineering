import { Module } from '@nestjs/common';
import { AgentRegistryService } from './agent-registry.service.js';
import { PricingService } from './pricing.service.js';

@Module({
  providers: [AgentRegistryService, PricingService],
  exports: [AgentRegistryService, PricingService],
})
export class AgentsModule {}
