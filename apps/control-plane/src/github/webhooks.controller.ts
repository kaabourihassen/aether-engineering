import { Controller, Headers, HttpCode, Inject, Logger, Post, Req } from '@nestjs/common';
import type { Queue } from 'bullmq';
import type { Request } from 'express';
import { Auth } from '../auth/auth.types.js';
import { problems } from '../common/problem.js';
import { DB, type Db } from '../database/database.module.js';
import { webhookDeliveries } from '../database/schema.js';
import { GITHUB_EVENTS_QUEUE } from '../queue/queue.module.js';
import { GithubApp } from './github-app.js';
import { verifySignature } from './webhook-signature.js';

/** IN-76: GitHub webhook ingress. Verify, store once, enqueue, answer 202; processing is asynchronous. */
@Controller('webhooks')
export class WebhooksController {
  private readonly logger = new Logger(WebhooksController.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(GITHUB_EVENTS_QUEUE) private readonly queue: Queue,
    private readonly github: GithubApp,
  ) {}

  @Auth('public')
  @Post('github')
  @HttpCode(202)
  async receive(
    @Req() req: Request,
    @Headers('x-github-delivery') deliveryId: string | undefined,
    @Headers('x-github-event') event: string | undefined,
    @Headers('x-hub-signature-256') signature: string | undefined,
  ): Promise<void> {
    const { config } = this.github.require();
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!deliveryId || !/^[\w-]{1,100}$/.test(deliveryId) || !event || !/^[a-z_]{1,64}$/.test(event)) {
      throw problems.validation([{ path: 'headers', message: 'X-GitHub-Delivery and X-GitHub-Event are required' }]);
    }
    if (!verifySignature(config.webhookSecret, raw, signature)) {
      // The attempt is logged without its payload (doc 10 §4).
      this.logger.warn(`webhook delivery ${deliveryId} (${event}) rejected: missing or invalid signature`);
      throw problems.unauthenticated('Invalid webhook signature');
    }
    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw.toString('utf8'));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
      payload = parsed as Record<string, unknown>;
    } catch {
      throw problems.validation([{ path: 'body', message: 'must be a JSON object' }]);
    }
    const installation = payload.installation as { id?: unknown } | undefined;
    const inserted = await this.db
      .insert(webhookDeliveries)
      .values({
        deliveryId, event, payload, signatureValid: true, status: 'received',
        action: typeof payload.action === 'string' ? payload.action : null,
        installationId: typeof installation?.id === 'number' ? installation.id : null,
      })
      .onConflictDoNothing({ target: webhookDeliveries.deliveryId })
      .returning({ id: webhookDeliveries.deliveryId });
    if (!inserted.length) return; // a redelivery: stored and enqueued the first time
    await this.queue.add('delivery', { deliveryId }, { jobId: deliveryId, attempts: 8, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: 1000, removeOnFail: 5000 });
  }
}
