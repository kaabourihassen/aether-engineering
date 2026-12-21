import { Controller, Get, Headers, Module, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import { z } from 'zod';
import type { Response } from 'express';
import { Auth } from '../auth/auth.types.js';
import { parseBody } from '../common/problem.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import { RunStreamService } from './run-stream.service.js';
import { sseSink } from './sse-sink.js';

const Seq = z.string().regex(/^\d{1,15}$/).transform(Number);
const StreamQuery = z.object({ after: Seq.optional() }).strict();

/** Realtime (doc 09, IN-40): the run live view. Org and project streams arrive with the M6 dashboard. */
@Auth('session')
@Controller('api/v1/stream')
export class RunStreamController {
  constructor(private readonly streams: RunStreamService) {}

  @Get('runs/:id')
  @ApiContract({
    summary: 'Live run stream (SSE): run.event (id = seq), run.status, run.end; resume with Last-Event-ID or ?after=<seq>',
    query: StreamQuery,
    response: null,
    stream: 'text/event-stream',
  })
  async run(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: unknown,
    @Res() res: Response,
    @Headers('last-event-id') lastEventId?: string,
  ) {
    // Listen for the client leaving before the first query, so a disconnect during it still stops the stream.
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const { after: afterQuery } = parseBody(StreamQuery, query);
    await this.streams.assertRun(id); // 404 as problem+json, before the stream starts
    if (abort.signal.aborted || res.destroyed) return;
    // The browser's own reconnect sends Last-Event-ID; a reconnect the dashboard opens itself sends ?after=.
    const header = Seq.safeParse(lastEventId ?? '');
    const after = Math.max(header.success ? header.data : 0, afterQuery ?? 0);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // nginx: do not buffer the stream
    });
    res.flushHeaders();
    await this.streams.pump(id, after, sseSink(res), abort.signal);
  }
}

@Module({ controllers: [RunStreamController], providers: [RunStreamService] })
export class RealtimeModule {}
