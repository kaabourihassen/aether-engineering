import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, lte } from 'drizzle-orm';
import { DB, type Db, type DbOrTx } from '../database/database.module.js';
import { type ModelPriceRow, modelPrices } from '../database/schema.js';

export interface RunPrice {
  inputPerMtok: number;
  outputPerMtok: number;
  cachedInputPerMtok: number;
}

const isoDate = (d: Date) => d.toISOString().slice(0, 10);

@Injectable()
export class PricingService {
  constructor(@Inject(DB) private readonly db: Db) {}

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
}
