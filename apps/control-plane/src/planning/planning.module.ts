import { Controller, HttpCode, Module, Param, ParseIntPipe, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ApprovalsModule } from '../approvals/approvals.module.js';
import { Auth, Roles } from '../auth/auth.types.js';
import { sessionActor } from '../common/session.js';
import { RunsModule } from '../runs/runs.module.js';
import { PlanningPolicy } from './planning.policy.js';
import { PlanningService } from './planning.service.js';

@Auth('session')
@Controller('api/v1/projects')
export class PlanningController {
  constructor(private readonly planning: PlanningService) {}

  /** doc 09 `requirements/{rev}:submit`, in the IN-01 path style. */
  @Roles('owner', 'maintainer')
  @Post(':id/requirements/:rev/submit')
  @HttpCode(200)
  submit(@Req() req: Request, @Param('id', new ParseUUIDPipe()) id: string, @Param('rev', new ParseIntPipe()) rev: number) {
    return this.planning.submit(id, rev, sessionActor(req));
  }
}

@Module({
  imports: [RunsModule, ApprovalsModule],
  controllers: [PlanningController],
  providers: [PlanningService, PlanningPolicy],
  exports: [PlanningService],
})
export class PlanningModule {}
