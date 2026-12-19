import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, lte } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { AuditService } from '../audit/audit.service.js';
import { DB, type Db, type DbOrTx } from '../database/database.module.js';
import { type ModelPriceRow, modelPrices } from '../database/schema.js';

export interface RunPrice {
  inputPerMtok: number;
  outputPerMtok: number;
  cachedInputPerMtok: number;
}

const isoDate = (d: Date) => d.toISOString().slice(0, 10);
const CACHE_WRITE_MULTIPLIER = 1.25;

@Injectable()
export class PricingService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  /** The price in force at `at`: the latest `effective_from <= at` (U-01: prices are data). */
  async priceFor(provider: string, model: string, at: Date = new Date(), tx: DbOrTx = this.db): Promise<ModelPriceRow | null> {
    const [row] = await tx
      .select()
      .from(modelPrices)
      .where(and(eq(modelPrices.provider, provider), eq(modelPrices.model, model), lte(modelPrices.effectiveFrom, isoDate(at))))
      .orderBy(desc(modelPrices.effectiveFrom))
      .limit(1);
    return row ?? null;
  }

  static toRunPrice(row: ModelPriceRow): RunPrice {
    return {
      inputPerMtok: Number(row.inputPerMtok),
      outputPerMtok: Number(row.outputPerMtok),
      cachedInputPerMtok: Number(row.cachedInputPerMtok ?? row.inputPerMtok),
    };
  }

  /** IN-19: tokens × price per million; cache reads at the cached rate, cache writes at 1.25 × the input rate. */
  cost(
    usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number; cacheWriteTokens?: number },
    price: Pick<ModelPriceRow, 'inputPerMtok' | 'outputPerMtok' | 'cachedInputPerMtok'>,
  ): number {
    const p = PricingService.toRunPrice(price as ModelPriceRow);
    const usd =
      (usage.inputTokens * p.inputPerMtok +
        usage.outputTokens * p.outputPerMtok +
        usage.cachedInputTokens * p.cachedInputPerMtok +
        (usage.cacheWriteTokens ?? 0) * p.inputPerMtok * CACHE_WRITE_MULTIPLIER) /
      1_000_000;
    return Math.round(usd * 1e6) / 1e6;
  }

  list(): Promise<ModelPriceRow[]> {
    return this.db.select().from(modelPrices).orderBy(asc(modelPrices.provider), asc(modelPrices.model), desc(modelPrices.effectiveFrom));
  }

  /** Sets the price effective from `effectiveFrom` (default today). A row for the same day is replaced. */
  async set(
    input: { provider: string; model: string; effectiveFrom?: string; inputPerMtok: number; outputPerMtok: number; cachedInputPerMtok?: number },
    actor: Actor,
  ): Promise<ModelPriceRow> {
    const values = {
      provider: input.provider,
      model: input.model,
      effectiveFrom: input.effectiveFrom ?? isoDate(new Date()),
      inputPerMtok: String(input.inputPerMtok),
      outputPerMtok: String(input.outputPerMtok),
      cachedInputPerMtok: input.cachedInputPerMtok === undefined ? null : String(input.cachedInputPerMtok),
    };
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(modelPrices)
        .values(values)
        .onConflictDoUpdate({
          target: [modelPrices.provider, modelPrices.model, modelPrices.effectiveFrom],
          set: { inputPerMtok: values.inputPerMtok, outputPerMtok: values.outputPerMtok, cachedInputPerMtok: values.cachedInputPerMtok },
        })
        .returning();
      await this.audit.append(tx, { actor, action: 'settings.model_price_set', subject: { type: 'model_price', id: `${values.provider}/${values.model}` }, data: { ...input, effectiveFrom: values.effectiveFrom } });
      return row!;
    });
  }

  static toDto(row: ModelPriceRow) {
    return { provider: row.provider, model: row.model, effectiveFrom: row.effectiveFrom, ...PricingService.toRunPrice(row), cachedInputPerMtokSet: row.cachedInputPerMtok !== null };
  }
}
