import { Controller, Get, Global, Module, Query } from '@nestjs/common';
import { z } from 'zod';
import { Roles } from '../auth/auth.types.js';
import { parseBody } from '../common/problem.js';
import { AuditService } from './audit.service.js';
import { AuditChainVerifier } from './chain-verifier.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';

const ListQuery = z.object({
  beforeSeq: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  action: z.string().max(100).optional(),
  subjectId: z.string().max(100).optional(),
});

@Controller('api/v1/audit-events')
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  @ApiContract({ summary: 'Audit events, newest first', query: ListQuery, response: R.AuditListResponse })
  async list(@Query() query: unknown) {
    const q = parseBody(ListQuery, query);
    const items = await this.audit.list(q);
    const last = items.at(-1);
    return { items, nextCursor: items.length === q.limit && last ? { beforeSeq: last.seq } : null };
  }

  @Get('verify')
  @Roles('owner')
  @ApiContract({ summary: 'Verify the audit hash chain', response: R.AuditVerifyResponse })
  verify() {
    return this.audit.verify();
  }
}

@Global()
@Module({ controllers: [AuditController], providers: [AuditService, AuditChainVerifier], exports: [AuditService] })
export class AuditModule {}
