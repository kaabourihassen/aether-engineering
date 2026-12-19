import { Body, Controller, Get, Put, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Auth, Roles } from '../auth/auth.types.js';
import { parseBody } from '../common/problem.js';
import { sessionActor } from '../common/session.js';
import { PricingService } from './pricing.service.js';

const PriceBody = z
  .object({
    provider: z.string().min(1).max(64),
    model: z.string().min(1).max(128),
    effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    inputPerMtok: z.number().min(0).max(100_000),
    outputPerMtok: z.number().min(0).max(100_000),
    cachedInputPerMtok: z.number().min(0).max(100_000).optional(),
  })
  .strict();

/** Model prices (U-01: pricing is data the PO maintains, never hard-coded). */
@Auth('session')
@Controller('api/v1/settings/model-prices')
export class PricesController {
  constructor(private readonly pricing: PricingService) {}

  @Get()
  async list() {
    return { items: (await this.pricing.list()).map((r) => PricingService.toDto(r)) };
  }

  @Roles('owner')
  @Put()
  async set(@Req() req: Request, @Body() body: unknown) {
    return PricingService.toDto(await this.pricing.set(parseBody(PriceBody, body), sessionActor(req)));
  }
}
