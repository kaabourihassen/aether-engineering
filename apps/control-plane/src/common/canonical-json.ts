/**
 * Deterministic JSON: object keys sorted recursively, `undefined` members dropped (as JSON.stringify does).
 * Used for hashing (audit chain, idempotency request hashes) so that logically equal values hash equally
 * regardless of key order (Postgres jsonb does not preserve key order).
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalise(value));
}

function normalise(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : normalise(v)));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = normalise(v);
  }
  return out;
}
