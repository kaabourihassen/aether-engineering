import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { Auth } from '../auth/auth.types.js';
import { problems } from '../common/problem.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';
import { PullRequestsService } from './pull-requests.service.js';

const uuid = new ParseUUIDPipe();

/** IN-81: read routes of the pull requests the platform opened. Never returns a token. */
@Auth('session')
@Controller('api/v1')
export class PullRequestsController {
  constructor(private readonly prs: PullRequestsService) {}

  @Get('tasks/:id/pull-request')
  @ApiContract({ summary: "The task's latest pull request (IN-81)", response: R.PullRequestResponse })
  async ofTask(@Param('id', uuid) id: string) {
    const pr = await this.prs.ofTask(id);
    if (!pr) throw problems.notFound('Pull request');
    const { githubNodeId: _node, bodySha256: _body, etag: _etag, checksEtag: _checks, githubUpdatedAt: _seen, securitySha: _sec, securityReasons: _why, ...rest } = pr;
    return rest;
  }

  @Get('pull-requests/:id/diff')
  @ApiContract({ summary: "The pull request's diff from GitHub, at most 2 MiB (IN-81)", response: R.PullRequestDiffResponse })
  diff(@Param('id', uuid) id: string) {
    return this.prs.diff(id);
  }
}
