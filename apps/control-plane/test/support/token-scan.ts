import type { Pool } from 'pg';

/**
 * M4 AC 4: where an installation token (`ghs_…`, or one of `tokens`) appears. Every base table of every non-system
 * schema is scanned row by row as text, and each of `extra` (logs, Redis job data, …) as a string. Returns the hits.
 */
export async function scanForTokens(pool: Pool, tokens: string[], extra: Record<string, string> = {}): Promise<string[]> {
  const pattern = ['ghs_[A-Za-z0-9]{8,}', ...tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))].join('|');
  const { rows: tables } = await pool.query<{ s: string; t: string }>(
    `SELECT table_schema AS s, table_name AS t FROM information_schema.tables
     WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema') AND table_schema NOT LIKE 'pg\\_%'`,
  );
  const hits: string[] = [];
  for (const { s, t } of tables) {
    const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${s}"."${t}" x WHERE x::text ~ $1`, [pattern]);
    if (rows[0]!.n > 0) hits.push(`${s}.${t}`);
  }
  const re = new RegExp(pattern);
  for (const [name, text] of Object.entries(extra)) if (re.test(text)) hits.push(name);
  return hits;
}
