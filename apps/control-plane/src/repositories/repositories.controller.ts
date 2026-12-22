import { Body, Controller, Get, Headers, Param, ParseUUIDPipe, Patch, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Auth, Roles } from '../auth/auth.types.js';
import { parseBody } from '../common/problem.js';
import { sessionActor } from '../common/session.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';
import { parseIfMatch } from '../tasks/tasks.controller.js';
import { RepositoriesService } from './repositories.service.js';

const Profile = z.record(z.string(), z.unknown());
const LocalBody = z.object({
  fullName: z.string().max(200), defaultBranch: z.string().min(1).max(200), enabled: z.boolean().default(true),
  // IN-44: the executor's fetch source and the repository's execution profile (contract ExecutionProfile@1).
  cloneUrl: z.string().min(1).max(2000).optional(), executionProfile: Profile.optional(),
});
const GithubBody = z.strictObject({
  installationId: z.number().int().positive(), githubRepoId: z.number().int().positive(), executionProfile: Profile.optional(),
});
const ConnectBody = z.union([GithubBody, LocalBody]);
const PatchBody = z.strictObject({
  executionProfile: Profile.optional(),
  sensitivePaths: z.array(z.string().min(1).max(500)).max(200).optional(),
  protectedBranches: z.array(z.string().min(1).max(200)).max(100).optional(),
});
const uuid = new ParseUUIDPipe();

@Auth('session')
@Controller('api/v1')
export class RepositoriesController {
  constructor(private readonly repositories: RepositoriesService) {}

  /** IN-12 local registration, or IN-74 connect of a repository the GitHub App can access. */
  @Roles('owner', 'maintainer')
  @Post('projects/:id/repositories')
  @ApiContract({ summary: 'Connect a GitHub repository (IN-74) or register a local one (IN-12)', body: ConnectBody, response: R.RepositoryResponse })
  connect(@Req() req: Request, @Param('id', uuid) id: string, @Body() body: unknown) {
    const input = body && typeof body === 'object' && 'installationId' in body ? parseBody(GithubBody, body) : parseBody(LocalBody, body);
    return this.repositories.connect(id, input, sessionActor(req));
  }

  @Get('repositories/:id')
  @ApiContract({ summary: 'Get a repository', response: R.RepositoryResponse })
  get(@Param('id', uuid) id: string) {
    return this.repositories.get(id);
  }

  @Roles('owner', 'maintainer')
  @Patch('repositories/:id')
  @ApiContract({ summary: 'Update a repository (If-Match: version)', body: PatchBody, response: R.RepositoryResponse })
  update(@Req() req: Request, @Param('id', uuid) id: string, @Headers('if-match') ifMatch: string | undefined, @Body() body: unknown) {
    const version = parseIfMatch(ifMatch);
    return this.repositories.update(id, parseBody(PatchBody, body), version, sessionActor(req));
  }
}
