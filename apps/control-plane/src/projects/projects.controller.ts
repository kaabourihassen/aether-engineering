import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Auth, Roles } from '../auth/auth.types.js';
import { parseBody } from '../common/problem.js';
import { sessionActor } from '../common/session.js';
import { ProjectsService, RequirementsService } from './projects.service.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';

const CreateProjectBody = z.object({ key: z.string(), name: z.string().min(1).max(200), description: z.string().max(10_000).optional() });
const RegisterRepositoryBody = z.object({
  fullName: z.string().max(200), defaultBranch: z.string().min(1).max(200), enabled: z.boolean().default(true),
  // IN-44: the executor's fetch source and the repository's execution profile (contract ExecutionProfile@1).
  cloneUrl: z.string().min(1).max(2000).optional(), executionProfile: z.record(z.string(), z.unknown()).optional(),
});
const CreateRequirementsBody = z.object({ title: z.string().min(1).max(300), bodyMd: z.string().min(1).max(500_000) });
const uuid = new ParseUUIDPipe();

@Auth('session')
@Controller('api/v1/projects')
export class ProjectsController {
  constructor(
    private readonly projects: ProjectsService,
    private readonly requirements: RequirementsService,
  ) {}

  @Get()
  @ApiContract({ summary: 'List projects', response: R.Items(R.ProjectResponse) })
  async list() {
    return { items: await this.projects.list() };
  }

  @Roles('owner', 'maintainer')
  @Post()
  @ApiContract({ summary: 'Create a project', body: CreateProjectBody, response: R.ProjectResponse })
  create(@Req() req: Request, @Body() body: unknown) {
    return this.projects.create(parseBody(CreateProjectBody, body), sessionActor(req));
  }

  @Get(':id')
  @ApiContract({ summary: 'Get a project', response: R.ProjectResponse })
  get(@Param('id', uuid) id: string) {
    return this.projects.get(id);
  }

  /** IN-12: manual registration until the GitHub App (M4). */
  @Roles('owner', 'maintainer')
  @Post(':id/repositories')
  @ApiContract({ summary: 'Register a repository (IN-12)', body: RegisterRepositoryBody, response: R.RepositoryResponse })
  registerRepository(@Req() req: Request, @Param('id', uuid) id: string, @Body() body: unknown) {
    return this.projects.registerRepository(id, parseBody(RegisterRepositoryBody, body), sessionActor(req));
  }

  @Get(':id/requirements')
  @ApiContract({ summary: 'List requirement documents', response: R.Items(R.RequirementDocumentResponse) })
  async listRequirements(@Param('id', uuid) id: string) {
    return { items: await this.requirements.list(id) };
  }

  @Roles('owner', 'maintainer')
  @Post(':id/requirements')
  @ApiContract({ summary: 'Create a requirements draft', body: CreateRequirementsBody, response: R.RequirementDocumentResponse })
  createRequirements(@Req() req: Request, @Param('id', uuid) id: string, @Body() body: unknown) {
    return this.requirements.createDraft(id, parseBody(CreateRequirementsBody, body), sessionActor(req));
  }
}
