import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { assertContract } from '@aether/contracts';
import { Auth } from '../auth/auth.types.js';
import { MemoryService } from './memory.service.js';

const uuid = new ParseUUIDPipe();

/** Runtime-facing memory API (doc 09 §3). The indexer uses the runtime service token (IN-26). */
@Controller('internal/v1/memory')
export class MemoryInternalController {
  constructor(private readonly memory: MemoryService) {}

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
