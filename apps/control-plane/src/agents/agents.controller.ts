import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Auth, Roles } from '../auth/auth.types.js';
import { parseBody } from '../common/problem.js';
import { sessionActor } from '../common/session.js';
import { toRunDto } from '../runs/runs.controller.js';
import { RunsService } from '../runs/runs.service.js';
import { AgentEvalsService } from './agent-evals.service.js';
import { AgentRegistryService } from './agent-registry.service.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';

const PatchBody = z.object({ enabled: z.boolean() }).strict();
const RunsQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });

@Auth('session')
@Controller('api/v1/agents')
export class AgentsController {
  constructor(
    private readonly registry: AgentRegistryService,
    private readonly runs: RunsService,
    private readonly evals: AgentEvalsService,
  ) {}

  @Get()
  @ApiContract({ summary: 'List agents', response: R.Items(R.AgentSummaryResponse) })
  async list() {
    return { items: await this.registry.list() };
  }

  @Get(':key')
  @ApiContract({ summary: 'Agent detail', response: R.AgentDetailResponse })
  async get(@Param('key') key: string) {
    return this.withEvals(await this.registry.detail(key));
  }

  private async withEvals<T extends { key: string }>(detail: T) {
    return { ...detail, evals: await this.evals.list(detail.key) };
  }

  @Roles('owner') // enabling/disabling agents is a PO decision (doc 09)
  @Patch(':key')
  @ApiContract({ summary: 'Enable or disable an agent', body: PatchBody, response: R.AgentDetailResponse })
  async patch(@Req() req: Request, @Param('key') key: string, @Body() body: unknown) {
    const { enabled } = parseBody(PatchBody, body);
    return this.withEvals(await this.registry.setEnabled(key, enabled, sessionActor(req)));
  }

  @Roles('owner')
  @Post(':key/versions/:version/activate')
  @HttpCode(200)
  @ApiContract({ summary: 'Activate a deployed agent version', response: R.AgentDetailResponse })
  async activate(@Req() req: Request, @Param('key') key: string, @Param('version') version: string) {
    return this.withEvals(await this.registry.activate(key, version, sessionActor(req)));
  }

  @Get(':key/runs')
  @ApiContract({ summary: 'Runs of an agent', query: RunsQuery, response: R.Items(R.RunResponse) })
  async agentRuns(@Param('key') key: string, @Query() query: unknown) {
    await this.registry.resolve(key); // 404 for unknown agents
    const { limit } = parseBody(RunsQuery, query);
    return { items: (await this.runs.list({ limit, agentKey: key })).map(toRunDto) };
  }
}
