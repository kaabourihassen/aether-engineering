import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, Res } from '@nestjs/common';
import { assertContract } from '@aether/contracts';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { Auth } from '../auth/auth.types.js';
import { parseBody, ProblemException, problems } from '../common/problem.js';
import type { AgentRunRow } from '../database/schema.js';
import { RunsService } from './runs.service.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';

const CreateRunBody = z.object({
  agentKey: z.string().regex(/^[a-z][a-z0-9-]{1,63}$/),
  purpose: z.string().min(1).max(200),
  input: z.record(z.string(), z.unknown()).default({}),
});
const ListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  rootRunId: z.string().uuid().optional(),
  projectId: z.string().uuid().optional(),
  taskId: z.string().uuid().optional(),
  agentKey: z.string().max(64).optional(),
  status: R.RunStatus.optional(),
}).strict();
const EventsQuery = z.object({ limit: z.coerce.number().int().min(1).max(1000).default(500) });

const uuid = new ParseUUIDPipe();

/** Public view of a run (never includes request hashes or tokens). */
export function toRunDto(r: AgentRunRow) {
  const { requestHash: _rh, idempotencyKey: _ik, ...rest } = r;
  return { ...rest, costUsd: Number(r.costUsd) };
}

function userId(req: Request): string {
  if (req.auth?.kind !== 'session') throw problems.unauthenticated();
  return req.auth.user.id;
}

/** Product-Owner API for agent runs (blueprint 09 §2 "Runs"). */
@Controller('api/v1/runs')
export class RunsController {
  constructor(private readonly runs: RunsService) {}

  @Post()
  @ApiContract({ summary: 'Start a run (Idempotency-Key header)', body: CreateRunBody, response: R.RunResponse })
  async create(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Body() body: unknown, @Headers('idempotency-key') key?: string) {
    if (!key || key.length > 200) throw new ProblemException(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required');
    const { run, created } = await this.runs.create(userId(req), parseBody(CreateRunBody, body), key);
    res.status(created ? 201 : 200);
    return toRunDto(run);
  }

  @Get()
  @ApiContract({ summary: 'List runs', query: ListQuery, response: R.Items(R.RunResponse) })
  async list(@Query() query: unknown) {
    return { items: (await this.runs.list(parseBody(ListQuery, query))).map(toRunDto) };
  }

  @Get(':id')
  @ApiContract({ summary: 'Get a run with its prompt version and LLM calls', response: R.RunDetailResponse })
  async get(@Param('id', uuid) id: string) {
    const run = await this.runs.get(id);
    return { ...toRunDto(run), promptVersion: { agentVersion: run.agentVersion, promptSha256: run.promptSha256 }, llmCallDetails: await this.runs.llmCallsOf(id) };
  }

  @Get(':id/events')
  @ApiContract({ summary: 'Run events', query: EventsQuery, response: R.Items(R.RunEventResponse) })
  async events(@Param('id', uuid) id: string, @Query() query: unknown) {
    return { items: await this.runs.listEvents(id, parseBody(EventsQuery, query).limit) };
  }

  @Get(':id/tool-calls/:toolCallId')
  @Auth('session')
  @ApiContract({ summary: 'One tool call: tool, input digest, outcome and the redacted output preview', response: R.ToolCallResponse })
  toolCall(@Param('id', uuid) id: string, @Param('toolCallId', uuid) toolCallId: string) {
    return this.runs.toolCall(id, toolCallId);
  }

  // Blueprint 09 writes these as `:cancel`; implemented as path segments (Express 5 reserves ':' in paths).
  @Post(':id/cancel')
  @HttpCode(200)
  @ApiContract({ summary: 'Cancel a run', response: R.RunResponse })
  async cancel(@Req() req: Request, @Param('id', uuid) id: string) {
    return toRunDto(await this.runs.cancel(id, userId(req)));
  }

  @Post(':id/pause')
  @HttpCode(200)
  @ApiContract({ summary: 'Pause a run', response: R.RunResponse })
  async pause(@Req() req: Request, @Param('id', uuid) id: string) {
    return toRunDto(await this.runs.pause(id, userId(req)));
  }

  @Post(':id/resume')
  @HttpCode(200)
  @ApiContract({ summary: 'Resume a paused run', response: R.RunResponse })
  async resume(@Req() req: Request, @Param('id', uuid) id: string) {
    return toRunDto(await this.runs.resume(id, userId(req)));
  }
}

function capability(req: Request) {
  if (req.auth?.kind !== 'capability') throw problems.unauthenticated();
  return req.auth.capability;
}

/** Runtime-facing API (blueprint 09 §3). Claim uses the runtime service token; the rest use the run capability token. */
@Controller('internal/v1/runs')
export class RunsInternalController {
  constructor(private readonly runs: RunsService) {}

  @Post(':id/claim')
  @Auth({ service: ['agent_runtime'] })
  @HttpCode(200)
  claim(@Param('id', uuid) id: string, @Body() body: unknown) {
    const req = assertContract('ClaimRequest', body);
    return this.runs.claim(id, req.workerId);
  }

  @Post(':id/heartbeat')
  @Auth('capability')
  @HttpCode(200)
  heartbeat(@Req() req: Request, @Param('id', uuid) id: string, @Body() body: unknown) {
    return this.runs.heartbeat(capability(req), id, assertContract('HeartbeatRequest', body));
  }

  @Post(':id/events')
  @Auth('capability')
  @HttpCode(202)
  events(@Req() req: Request, @Param('id', uuid) id: string, @Body() body: unknown) {
    return this.runs.ingestEvents(capability(req), id, assertContract('RunEventBatch', body));
  }

  @Post(':id/complete')
  @Auth('capability')
  @HttpCode(200)
  async complete(@Req() req: Request, @Param('id', uuid) id: string, @Body() body: unknown) {
    const run = await this.runs.complete(capability(req), id, assertContract('AgentRunResult', body));
    return { status: run.status };
  }

  @Post(':id/fail')
  @Auth('capability')
  @HttpCode(200)
  async fail(@Req() req: Request, @Param('id', uuid) id: string, @Body() body: unknown) {
    const run = await this.runs.fail(capability(req), id, assertContract('RunFailureReport', body));
    return { status: run.status };
  }
}
