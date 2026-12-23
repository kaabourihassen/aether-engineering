import { Controller, HttpCode, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Auth, Roles } from '../auth/auth.types.js';
import { sessionUserId } from '../common/session.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';
import { RunsService } from './runs.service.js';

const uuid = new ParseUUIDPipe();

/**
 * M6 AC 3 (doc 09 `/projects/{id}:pause`, `:resume`, written as path segments like the run directives). It lives with
 * the runs because the directives are run state; ProjectsModule keeps the project's own data.
 */
@Auth('session')
@Controller('api/v1/projects')
export class ProjectControlsController {
  constructor(private readonly runs: RunsService) {}

  @Roles('owner', 'maintainer')
  @Post(':id/pause')
  @HttpCode(200)
  @ApiContract({ summary: 'Pause all agent execution of a project (directive to its running runs; queued runs wait)', response: R.ProjectResponse })
  pause(@Req() req: Request, @Param('id', uuid) id: string) {
    return this.runs.pauseProject(id, sessionUserId(req));
  }

  @Roles('owner', 'maintainer')
  @Post(':id/resume')
  @HttpCode(200)
  @ApiContract({ summary: 'Resume a paused project (its paused runs are re-queued from their checkpoints)', response: R.ProjectResponse })
  resume(@Req() req: Request, @Param('id', uuid) id: string) {
    return this.runs.resumeProject(id, sessionUserId(req));
  }
}
