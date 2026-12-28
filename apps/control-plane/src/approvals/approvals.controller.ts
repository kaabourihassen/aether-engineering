import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Auth, Roles } from '../auth/auth.types.js';
import { parseBody } from '../common/problem.js';
import { sessionUserId } from '../common/session.js';
import { ApprovalsService } from './approvals.service.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';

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
  @ApiContract({ summary: 'List approvals', query: ListQuery, response: R.Items(R.ApprovalResponse) })
  async list(@Query() query: unknown) {
    return { items: await this.approvals.list(parseBody(ListQuery, query)) };
  }

  @Get(':id')
  @ApiContract({ summary: 'Get an approval with its subject (plan or document)', response: R.ApprovalDetailResponse })
  get(@Param('id', uuid) id: string) {
    return this.approvals.detail(id);
  }

  @Roles('owner') // only the PO decides approvals (doc 13)
  @Post(':id/approve')
  @HttpCode(200)
  @ApiContract({ summary: 'Approve (owner; TOTP for step-up kinds)', body: DecisionBody, response: R.ApprovalResponse })
  approve(@Req() req: Request, @Param('id', uuid) id: string, @Body() body: unknown) {
    const { note, totpCode } = parseBody(DecisionBody, body ?? {});
    return this.approvals.decide(id, 'approve', sessionUserId(req), note, totpCode);
  }

  @Roles('owner') // only the PO decides approvals (doc 13)
  @Post(':id/reject')
  @HttpCode(200)
  @ApiContract({ summary: 'Reject (owner; TOTP for step-up kinds)', body: DecisionBody, response: R.ApprovalResponse })
  reject(@Req() req: Request, @Param('id', uuid) id: string, @Body() body: unknown) {
    const { note, totpCode } = parseBody(DecisionBody, body ?? {});
    return this.approvals.decide(id, 'reject', sessionUserId(req), note, totpCode);
  }

  @Roles('owner') // IN-141: only the PO takes back an approved merge, before GitHub merges it
  @Post(':id/withdraw')
  @HttpCode(200)
  @ApiContract({ summary: 'Withdraw an approved merge before it is merged (owner; TOTP; note required)', body: DecisionBody, response: R.ApprovalResponse })
  withdraw(@Req() req: Request, @Param('id', uuid) id: string, @Body() body: unknown) {
    const { note, totpCode } = parseBody(DecisionBody, body ?? {});
    return this.approvals.withdraw(id, sessionUserId(req), note, totpCode);
  }
}
