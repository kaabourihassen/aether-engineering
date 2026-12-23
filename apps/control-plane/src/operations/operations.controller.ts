import { Body, Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Auth, Roles } from '../auth/auth.types.js';
import { parseBody } from '../common/problem.js';
import { sessionActor } from '../common/session.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';
import { DeadLettersService } from './dead-letters.service.js';

const ListQuery = z.strictObject({ status: z.enum(['open', 'resolved', 'all']).default('open') });
const ResolveBody = z.strictObject({ note: z.string().trim().min(1).max(2000) });
const Empty = z.strictObject({});
const uuid = new ParseUUIDPipe();

@Auth('session')
@Controller('api/v1/dead-letters')
export class DeadLettersController {
  constructor(private readonly letters: DeadLettersService) {}

  @Get()
  @ApiContract({ summary: 'Dead letters (jobs that exhausted their retries), newest first', query: ListQuery, response: R.Items(R.DeadLetterItemResponse) })
  async list(@Query() query: unknown) {
    return { items: await this.letters.list(parseBody(ListQuery, query).status) };
  }

  @Roles('owner')
  @Post(':id/retry')
  @HttpCode(200)
  @ApiContract({ summary: 'Retry a dead run as a new attempt (not for a task run)', body: Empty, response: R.DeadLetterResponse })
  retry(@Req() req: Request, @Param('id', uuid) id: string) {
    return this.letters.retry(id, sessionActor(req));
  }

  @Roles('owner')
  @Post(':id/resolve')
  @HttpCode(200)
  @ApiContract({ summary: 'Resolve a dead letter with a note', body: ResolveBody, response: R.DeadLetterResponse })
  resolve(@Req() req: Request, @Param('id', uuid) id: string, @Body() body: unknown) {
    return this.letters.resolve(id, parseBody(ResolveBody, body).note, sessionActor(req));
  }
}

/** Doc 09 `/settings` (M6c): the deployment's effective configuration. Secrets appear only as presence booleans. */
@Auth('session')
@Controller('api/v1/settings')
export class SettingsController {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  @Get()
  @ApiContract({ summary: 'Effective settings (no secret values; model prices at /settings/model-prices)', response: R.SettingsResponse })
  get() {
    const c = this.config;
    return {
      modelAliases: c.MODEL_ALIASES,
      runLimits: {
        leaseSeconds: c.RUN_LEASE_SECONDS, heartbeatIntervalSeconds: c.RUN_HEARTBEAT_INTERVAL_SECONDS, maxAttempts: c.RUN_MAX_ATTEMPTS,
        maxInfraFailures: c.RUN_MAX_INFRA_FAILURES, planMaxAttempts: c.PLAN_MAX_ATTEMPTS,
      },
      securityScanners: c.SECURITY_SCANNERS,
      embeddingModel: c.EMBEDDING_MODEL,
      github: { configured: c.github !== null, appSlug: c.github?.slug ?? null },
      secrets: {
        githubAppPrivateKey: Boolean(c.github?.privateKeyPem), githubWebhookSecret: Boolean(c.github?.webhookSecret),
        evidenceSigningKey: Boolean(c.evidenceSigningKey), tokenSigningKey: Boolean(c.tokenSigningKeyPem),
      },
      modelPricesPath: '/api/v1/settings/model-prices',
    };
  }
}
