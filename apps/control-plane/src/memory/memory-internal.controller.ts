import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import { assertContract } from '@aether/contracts';
import type { Request } from 'express';
import { Auth } from '../auth/auth.types.js';
import { problems } from '../common/problem.js';
import { MemorySearchService } from './memory-search.service.js';
import { MemoryService } from './memory.service.js';

const uuid = new ParseUUIDPipe();

/** Runtime-facing memory API (doc 09 §3). The indexer uses the runtime service token (IN-26); search uses the run's capability token. */
@Controller('internal/v1/memory')
export class MemoryInternalController {
  constructor(
    private readonly memory: MemoryService,
    private readonly searchService: MemorySearchService,
  ) {}

  /** IN-27: scope comes from the token's claims; the body is strict, so it cannot name a project, task or scope. */
  @Post('search')
  @Auth('capability')
  @HttpCode(200)
  search(@Req() req: Request, @Body() body: unknown) {
    if (req.auth?.kind !== 'capability') throw problems.unauthenticated();
    return this.searchService.search(req.auth.capability, assertContract('MemorySearchRequest', body));
  }

  @Get('documents/:id')
  @Auth({ service: ['agent_runtime'] })
  document(@Param('id', uuid) id: string) {
    return this.memory.getBody(id);
  }

  @Post('chunks')
  @Auth({ service: ['agent_runtime'] })
  @HttpCode(200)
  chunks(@Body() body: unknown) {
    return this.memory.upsertChunks(assertContract('MemoryChunksUpsert', body));
  }
}
