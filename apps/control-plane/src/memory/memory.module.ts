import { Module } from '@nestjs/common';
import { MemoryInternalController } from './memory-internal.controller.js';
import { MemorySearchService } from './memory-search.service.js';
import { MemoryService } from './memory.service.js';
import { PoliciesSync } from './policies-sync.js';

@Module({
  controllers: [MemoryInternalController],
  providers: [MemoryService, MemorySearchService, PoliciesSync],
  exports: [MemoryService, MemorySearchService],
})
export class MemoryModule {}
