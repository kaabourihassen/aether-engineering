import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Auth, Roles } from '../auth/auth.types.js';
import { parseBody } from '../common/problem.js';
import { sessionUserId } from '../common/session.js';
import { ApprovalsService } from './approvals.service.js';

const DecisionBody = z.object({ note: z.string().max(2000).optional(), totpCode: z.string().regex(/^\d{6}$/).optional() }).default({});
const ListQuery = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'expired', 'superseded']).optional(),
  projectId: z.string().uuid().optional(),
});
const uuid = new ParseUUIDPipe();

@Auth('session')
@Controller('api/v1/approvals')
export class ApprovalsController {
  constructor(private readonly approvals: ApprovalsService) {}

  @Get()
  async list(@Query() query: unknown) {
    return { items: await this.approvals.list(parseBody(ListQuery, query)) };
  }

  @Get(':id')
  get(@Param('id', uuid) id: string) {
    return this.approvals.get(id);
  }

  @Roles('owner') // only the PO decides approvals (doc 13)
  @Post(':id/approve')
  @HttpCode(200)
  approve(@Req() req: Request, @Param('id', uuid) id: string, @Body() body: unknown) {
    const { note, totpCode } = parseBody(DecisionBody, body ?? {});
    return this.approvals.decide(id, 'approve', sessionUserId(req), note, totpCode);
  }

  @Roles('owner') // only the PO decides approvals (doc 13)
  @Post(':id/reject')
  @HttpCode(200)
  reject(@Req() req: Request, @Param('id', uuid) id: string, @Body() body: unknown) {
    const { note, totpCode } = parseBody(DecisionBody, body ?? {});
    return this.approvals.decide(id, 'reject', sessionUserId(req), note, totpCode);
  }
}
