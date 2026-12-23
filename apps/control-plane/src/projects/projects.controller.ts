import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Auth, Roles } from '../auth/auth.types.js';
import { parseBody } from '../common/problem.js';
import { sessionActor } from '../common/session.js';
import { ProjectsService, RequirementsService } from './projects.service.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';

const CreateProjectBody = z.object({ key: z.string(), name: z.string().min(1).max(200), description: z.string().max(10_000).optional() });
const CreateRequirementsBody = z.object({ title: z.string().min(1).max(300), bodyMd: z.string().min(1).max(500_000) });
/** Dollars: positive, at most 1 000 000, whole cents (M7c budgets). */
const money = z
  .number()
  .positive()
  .max(1_000_000)
  .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'at most 2 decimals');
const UpdateProjectBody = z.object({ budgetUsdMonthly: money.nullable().optional(), budgetUsdPerTask: money.nullable().optional() }).strict();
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

  @Roles('owner')
  @Patch(':id')
  @ApiContract({ summary: "Update a project's budgets (null: the default)", body: UpdateProjectBody, response: R.ProjectResponse })
  update(@Req() req: Request, @Param('id', uuid) id: string, @Body() body: unknown) {
    return this.projects.updateBudgets(id, parseBody(UpdateProjectBody, body), sessionActor(req));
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
