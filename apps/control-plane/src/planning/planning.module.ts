import { Body, Controller, Get, HttpCode, Module, Param, ParseIntPipe, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import { z } from 'zod';
import { parseBody } from '../common/problem.js';
import type { Request } from 'express';
import { ApprovalsModule } from '../approvals/approvals.module.js';
import { Auth, Roles } from '../auth/auth.types.js';
import { sessionActor } from '../common/session.js';
import { MemoryModule } from '../memory/memory.module.js';
import { RunsModule } from '../runs/runs.module.js';
import { TasksModule } from '../tasks/tasks.module.js';
import { AdrRevisionPolicy } from './adr-revision.policy.js';
import { ArchitecturePolicy } from './architecture.policy.js';
import { BreakdownPolicy } from './breakdown.policy.js';
import { ReadinessService } from './readiness.service.js';
import { WorkflowModule } from '../workflow/workflow.module.js';
import { PlanRunsService } from './plan-runs.service.js';
import { PlanningPolicy } from './planning.policy.js';
import { PlanningService } from './planning.service.js';
import { TlRecoveryService } from './tl-recovery.service.js';
import { PlansReadService } from './plans.read.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';

@Auth('session')
@Controller('api/v1/projects')
export class PlanningController {
  constructor(
    private readonly planning: PlanningService,
    private readonly recovery: TlRecoveryService,
    private readonly plans: PlansReadService,
  ) {}

  @Get(':id/plans')
  @ApiContract({ summary: 'Plans of a project with their progress (IN-43)', response: R.Items(R.PlanSummaryResponse) })
  async listPlans(@Param('id', new ParseUUIDPipe()) id: string) {
    return { items: await this.plans.listPlans(id) };
  }

  /** doc 09 `requirements/{rev}:submit`, in the IN-01 path style. */
  @Roles('owner', 'maintainer')
  @Post(':id/requirements/:rev/submit')
  @HttpCode(200)
  @ApiContract({ summary: 'Submit a requirements revision; starts the PM run', response: R.SubmitResponse })
  submit(@Req() req: Request, @Param('id', new ParseUUIDPipe()) id: string, @Param('rev', new ParseIntPipe()) rev: number) {
    return this.planning.submit(id, rev, sessionActor(req));
  }

  /** Review C1: restarts the step of an approved plan that stopped (an architecture or a story breakdown). */
  @Roles('owner', 'maintainer')
  @Post(':id/plans/:planId/resume')
  @HttpCode(200)
  @ApiContract({ summary: 'Resume a stopped plan (IN-38)', response: R.ResumeResponse })
  resume(@Req() req: Request, @Param('id', new ParseUUIDPipe()) id: string, @Param('planId', new ParseUUIDPipe()) planId: string) {
    return this.recovery.resume(id, planId, sessionActor(req));
  }
}

const ReviseBody = z.object({ note: z.string().max(2000) });

/** IN-128: the PO asks the TL to revise an approved ADR; the replacement comes back as an approval. */
@Auth('session')
@Controller('api/v1/approvals')
export class AdrRevisionController {
  constructor(private readonly revisions: AdrRevisionPolicy) {}

  @Roles('owner') // only the PO decides architecture (doc 13)
  @Post(':id/revise')
  @HttpCode(202)
  @ApiContract({ summary: 'Revise an approved ADR (IN-128): the TL proposes a replacement', body: ReviseBody, response: R.ReviseResponse })
  revise(@Req() req: Request, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: unknown) {
    return this.revisions.revise(id, parseBody(ReviseBody, body ?? {}).note, sessionActor(req));
  }
}

@Module({
  imports: [RunsModule, ApprovalsModule, TasksModule, MemoryModule, WorkflowModule],
  controllers: [PlanningController, AdrRevisionController],
  providers: [PlanningService, PlanningPolicy, PlanRunsService, ArchitecturePolicy, ReadinessService, BreakdownPolicy, TlRecoveryService, PlansReadService, AdrRevisionPolicy],
  exports: [PlanningService, ReadinessService],
})
export class PlanningModule {}
