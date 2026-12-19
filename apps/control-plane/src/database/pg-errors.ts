import { DatabaseError } from 'pg';

/** The Postgres error behind a failed query. Drizzle wraps driver errors and keeps the original as `cause`. */
export function pgError(err: unknown): DatabaseError | undefined {
  for (let e: unknown = err, depth = 0; e && depth < 3; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof DatabaseError) return e;
  }
  return undefined;
}

export const isUniqueViolation = (err: unknown): boolean => pgError(err)?.code === '23505';
