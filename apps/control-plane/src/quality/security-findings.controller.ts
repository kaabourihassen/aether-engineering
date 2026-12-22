import { Body, Controller, Inject, Injectable, Param, ParseUUIDPipe, Patch, Req } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { Request } from 'express';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { AuthService } from '../auth/auth.service.js';
import { Auth, Roles } from '../auth/auth.types.js';
import { parseBody, problems } from '../common/problem.js';
import { sessionUserId } from '../common/session.js';
import { DB, type Db } from '../database/database.module.js';
import { repositories, type SecurityFindingRow, securityFindings } from '../database/schema.js';
import { retryOnConflict } from '../database/tx-retry.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';

const TriageBody = z.object({
  status: z.enum(['false_positive', 'accepted_risk', 'open']),
  note: z.string().trim().min(1).max(2000),
  totpCode: z.string().regex(/^\d{6}$/).optional(),
});
type Triage = z.infer<typeof TriageBody>;
/** Doc 10 §3: changing what blocks a merge on a CRITICAL or HIGH is a sensitive operation. */
const STEP_UP = new Set(['CRITICAL', 'HIGH']);

/**
 * IN-109 (doc 05 §5.9): only a person closes a scanner finding. The PO marks it a false positive or an accepted risk
 * (or opens it again) with a note; SecurityPolicy carries the latest such triage to later scans of the same finding.
 */
@Injectable()
export class SecurityFindingsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
  ) {}

  async triage(id: string, userId: string, body: Triage): Promise<SecurityFindingRow> {
    const [current] = await this.db.select().from(securityFindings).where(eq(securityFindings.id, id));
    if (!current) throw problems.notFound('Security finding');
    if (STEP_UP.has(current.severity)) await this.auth.verifyStepUp(userId, body.totpCode);
    return retryOnConflict(() => this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(securityFindings).where(eq(securityFindings.id, id)).for('update');
      const humanTriage = { status: body.status, note: body.note, triagedBy: userId, triagedAt: new Date().toISOString() };
      const [updated] = await tx
        .update(securityFindings)
        .set({ status: body.status, details: { ...row!.details, humanTriage } })
        .where(eq(securityFindings.id, id))
        .returning();
      const [repo] = await tx.select({ projectId: repositories.projectId }).from(repositories).where(eq(repositories.id, row!.repositoryId));
      await this.audit.append(tx, {
        actor: { type: 'human', userId }, action: 'security_finding.triaged', projectId: repo?.projectId ?? null, subject: { type: 'security_finding', id },
        data: { from: row!.status, to: body.status, severity: row!.severity, scanner: row!.scanner, ruleId: row!.details.ruleId ?? null, file: row!.file },
      });
      return updated!;
    }));
  }
}

const toResponse = (f: SecurityFindingRow) => ({
  id: f.id, reviewId: f.reviewId, repositoryId: f.repositoryId, headSha: f.headSha, source: f.source, scanner: f.scanner, cwe: f.cwe,
  severity: f.severity, file: f.file, line: f.line, title: f.title, details: f.details, status: f.status, createdAt: f.createdAt.toISOString(),
});

@Auth('session')
@Controller('api/v1/security-findings')
export class SecurityFindingsController {
  constructor(private readonly findings: SecurityFindingsService) {}

  @Roles('owner') // doc 05 §5.9: a person, the PO, closes a scanner finding
  @Patch(':id')
  @ApiContract({ summary: 'Triage a security finding (owner; a note; TOTP for CRITICAL/HIGH)', body: TriageBody, response: R.SecurityFindingResponse })
  async triage(@Req() req: Request, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: unknown) {
    return toResponse(await this.findings.triage(id, sessionUserId(req), parseBody(TriageBody, body)));
  }
}
