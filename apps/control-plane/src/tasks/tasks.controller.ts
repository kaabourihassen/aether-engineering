import { Body, Controller, Delete, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { Auth, Roles } from '../auth/auth.types.js';
import { parseBody, ProblemException, problems } from '../common/problem.js';
import { sessionActor } from '../common/session.js';
import { TASK_STATUSES } from '../database/schema.js';
import { ProjectsService } from '../projects/projects.service.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import { WorkspacesService } from '../workspaces/workspaces.service.js';
import { TasksService } from './tasks.service.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';

const KIND = z.enum(['epic', 'story', 'task']);
const ROLE = z.enum(['backend', 'frontend', 'ai', 'devops']);
const STATUS = z.enum(TASK_STATUSES);

const CreateTaskBody = z.object({
  kind: KIND,
  title: z.string().min(1).max(300),
  description: z.string().max(50_000).optional(),
  type: z.enum(['feature', 'bugfix', 'infrastructure']).optional(),
  parentId: z.string().uuid().optional(),
  priority: z.enum(['P0', 'P1', 'P2', 'P3']).optional(),
  requiredRole: ROLE.optional(),
  repositoryId: z.string().uuid().optional(),
  criteria: z.array(z.object({ ref: z.string().min(1).max(20), text: z.string().min(1).max(2000) })).max(50).optional(),
  spec: z.record(z.string(), z.unknown()).optional(),
});
const BoardQuery = z.object({ status: STATUS.optional(), kind: KIND.optional(), role: ROLE.optional(), parent: z.string().uuid().optional(), q: z.string().max(200).optional() });
const TransitionBody = z.object({ to: STATUS, reason: z.string().max(2000).optional(), approvalId: z.string().uuid().optional() });
const RESUMES_DEVELOPER: readonly string[] = ['ASSIGNED', 'IN_PROGRESS', 'CHANGES_REQUESTED'];
const DependencyBody = z.object({ dependsOnId: z.string().uuid() });
const uuid = new ParseUUIDPipe();

/** Parses `If-Match: "3"` (also `W/"3"` or `3`) into an expected task version. */
export function parseIfMatch(header: string | undefined): number {
  if (header === undefined || header.trim() === '') {
    throw new ProblemException(428, 'PRECONDITION_REQUIRED', 'If-Match header is required', 'send the task version you last saw, e.g. If-Match: "3"');
  }
  const m = /^(?:W\/)?"?(\d{1,9})"?$/.exec(header.trim());
  if (!m) throw problems.validation([{ path: 'If-Match', message: 'must be a task version, e.g. "3"' }]);
  return Number(m[1]);
}

const etag = (version: number) => `"${version}"`;

@Auth('session')
@Controller('api/v1')
export class TasksController {
  constructor(
    private readonly tasks: TasksService,
    private readonly projects: ProjectsService,
    private readonly workflow: WorkflowService,
    private readonly workspaces: WorkspacesService,
  ) {}

  @Get('projects/:id/tasks')
  @ApiContract({ summary: 'Task board; epics and stories carry their derived status', query: BoardQuery, response: R.Items(R.BoardItemResponse) })
  async board(@Param('id', uuid) projectId: string, @Query() query: unknown) {
    const { parent, ...filter } = parseBody(BoardQuery, query);
    await this.projects.get(projectId);
    return { items: await this.tasks.board(projectId, { ...filter, parentId: parent }) };
  }

  @Roles('owner', 'maintainer')
  @Post('projects/:id/tasks')
  @ApiContract({ summary: 'Create a task', body: CreateTaskBody, response: R.TaskResponse })
  create(@Req() req: Request, @Param('id', uuid) projectId: string, @Body() body: unknown) {
    return this.tasks.create(projectId, parseBody(CreateTaskBody, body), sessionActor(req));
  }

  @Get('tasks/:id')
  @ApiContract({ summary: 'Task detail (ETag: task version)', response: R.TaskDetailResponse })
  async get(@Param('id', uuid) id: string, @Res({ passthrough: true }) res: Response) {
    const detail = await this.tasks.get(id);
    res.setHeader('ETag', etag(detail.task.version));
    return detail;
  }

  @Get('tasks/:id/transitions')
  @ApiContract({ summary: 'Task transitions', response: R.Items(R.TransitionResponse) })
  async history(@Param('id', uuid) id: string) {
    await this.tasks.get(id);
    return { items: await this.workflow.history(id) };
  }

  // A human transition acts as the PO in the state machine (doc 12 §2), so only the owner may make one.
  @Roles('owner')
  @Post('tasks/:id/transitions')
  @HttpCode(200)
  @ApiContract({ summary: 'Transition a task (If-Match: version)', body: TransitionBody, response: R.TaskResponse })
  async transition(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id', uuid) id: string,
    @Body() body: unknown,
    @Headers('if-match') ifMatch?: string,
  ) {
    const expectedVersion = parseIfMatch(ifMatch);
    const input = parseBody(TransitionBody, body);
    // IN-144: a developer task resumed by the PO first takes in what merged on the default branch meanwhile.
    if (RESUMES_DEVELOPER.includes(input.to)) {
      const { task: current } = await this.tasks.get(id);
      if (current.status === 'BLOCKED') await this.workspaces.updateFromBase(id, sessionActor(req));
    }
    const { task } = await this.workflow.transition({ taskId: id, actor: sessionActor(req), expectedVersion, ...input });
    res.setHeader('ETag', etag(task.version));
    return task;
  }

  @Roles('owner', 'maintainer')
  @Post('tasks/:id/dependencies')
  @HttpCode(204)
  @ApiContract({ summary: 'Add a dependency', body: DependencyBody, response: null })
  async addDependency(@Req() req: Request, @Param('id', uuid) id: string, @Body() body: unknown) {
    await this.tasks.addDependency(id, parseBody(DependencyBody, body).dependsOnId, sessionActor(req));
  }

  @Roles('owner', 'maintainer')
  @Delete('tasks/:id/dependencies/:dependsOnId')
  @HttpCode(204)
  @ApiContract({ summary: 'Remove a dependency', response: null })
  async removeDependency(@Req() req: Request, @Param('id', uuid) id: string, @Param('dependsOnId', uuid) dependsOnId: string) {
    await this.tasks.removeDependency(id, dependsOnId, sessionActor(req));
  }
}
