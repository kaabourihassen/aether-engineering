import { Controller, Get, Headers, Module, Param, ParseUUIDPipe, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Auth } from '../auth/auth.types.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import { RunStreamService } from './run-stream.service.js';

/** Realtime (doc 09, IN-40): the run live view. Org and project streams arrive with the M6 dashboard. */
@Auth('session')
@Controller('api/v1/stream')
export class RunStreamController {
  constructor(private readonly streams: RunStreamService) {}

  @Get('runs/:id')
  @ApiContract({
    summary: 'Live run stream (SSE): run.event (id = seq), run.status, run.end; resume with Last-Event-ID',
    response: null,
    stream: 'text/event-stream',
  })
  async run(@Param('id', new ParseUUIDPipe()) id: string, @Req() req: Request, @Res() res: Response, @Headers('last-event-id') lastEventId?: string) {
    await this.streams.assertRun(id); // 404 as problem+json, before the stream starts
    const after = /^\d{1,15}$/.test(lastEventId ?? '') ? Number(lastEventId) : 0;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // nginx: do not buffer the stream
    });
    res.flushHeaders();
    const abort = new AbortController();
    req.on('close', () => abort.abort());
    await this.streams.pump(id, after, { write: (f) => !res.writableEnded && res.write(f) !== undefined, end: () => res.end() }, abort.signal);
  }
}

@Module({ controllers: [RunStreamController], providers: [RunStreamService] })
export class RealtimeModule {}
