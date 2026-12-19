import { pgError } from './pg-errors.js';

/** deadlock_detected, serialization_failure: Postgres aborted the transaction; running it again is safe. */
const RETRYABLE = new Set(['40P01', '40001']);

/**
 * Runs `fn` (one whole top-level transaction) again when Postgres aborted it to break a deadlock or a serialization
 * conflict (review I2): workflow hooks take row locks in several orders, and the loser must not become a 500.
 */
export async function retryOnConflict<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= attempts || !RETRYABLE.has(pgError(e)?.code ?? '')) throw e;
      await new Promise((resolve) => setTimeout(resolve, 10 * attempt + Math.random() * 40));
    }
  }
}
