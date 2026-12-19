import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, type ClientConfig } from 'pg';
import { sha256Hex } from '../common/ids.js';

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

const LOCK_KEY = 0x0ae7_4e12; // arbitrary constant: one migrator at a time

/**
 * Minimal forward-only SQL migrator. Each file in `dir` (sorted by name) is applied once, in its own
 * transaction, and recorded with its checksum. Editing an applied migration is detected and rejected.
 */
export async function migrate(
  connection: ClientConfig,
  dir: string,
  opts: { appRolePassword?: string; log?: (msg: string) => void } = {},
): Promise<MigrationResult> {
  const log = opts.log ?? (() => {});
  const client = new Client(connection);
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const { rows } = await client.query<{ version: string; checksum: string }>('SELECT version, checksum FROM public.schema_migrations');
    const done = new Map(rows.map((r) => [r.version, r.checksum]));
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    const result: MigrationResult = { applied: [], skipped: [] };
    for (const file of files) {
      const sql = readFileSync(join(dir, file), 'utf8').replace(/\r\n/g, '\n');
      const checksum = sha256Hex(sql);
      const prev = done.get(file);
      if (prev) {
        if (prev !== checksum) throw new Error(`Migration ${file} was modified after being applied (checksum mismatch)`);
        result.skipped.push(file);
        continue;
      }
      log(`applying ${file}`);
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO public.schema_migrations (version, checksum) VALUES ($1, $2)', [file, checksum]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`, { cause: err });
      }
      result.applied.push(file);
    }
    if (opts.appRolePassword) {
      await client.query(`ALTER ROLE aether_app WITH LOGIN PASSWORD ${client.escapeLiteral(opts.appRolePassword)}`);
    }
    return result;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    await client.end();
  }
}
