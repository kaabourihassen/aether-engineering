import { Module } from '@nestjs/common';
import { MemoryInternalController } from './memory-internal.controller.js';
import { MemoryService } from './memory.service.js';
import { PoliciesSync } from './policies-sync.js';

@Module({
  controllers: [MemoryInternalController],
  providers: [MemoryService, PoliciesSync],
  exports: [MemoryService],
})
export class MemoryModule {}
