import { Module } from '@nestjs/common';
import { AgentRegistryService } from './agent-registry.service.js';

@Module({
  providers: [AgentRegistryService],
  exports: [AgentRegistryService],
})
export class AgentsModule {}
