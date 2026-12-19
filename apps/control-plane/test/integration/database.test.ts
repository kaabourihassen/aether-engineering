import { getTableColumns, getTableName } from 'drizzle-orm';
import { writeFileSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { AuditService } from '../../src/audit/audit.service.js';
import { createDb } from '../../src/database/database.module.js';
import { migrate } from '../../src/database/migrator.js';
import { schema } from '../../src/database/schema.js';
import { type Infra, MIGRATIONS_DIR, startInfra } from './harness.js';

let infra: Infra;
let appPool: Pool;

beforeAll(async () => {
  infra = await startInfra();
  appPool = new Pool({ host: infra.pg.getHost(), port: infra.pg.getPort(), database: 'aether', user: 'aether_app', password: infra.secrets.dbApp, max: 30 });
  appPool.on('error', () => {}); // container shutdown in afterAll terminates idle clients (57P01)
});
afterAll(async () => {
  await appPool?.end();
  await infra?.stop();
});

describe('migrations (M1 AC: every migration applies on an empty DB)', () => {
  it('applied every migration file and is a no-op when re-run', async () => {
    const { rows } = await infra.ownerPool.query('SELECT version FROM schema_migrations ORDER BY version');
    expect(rows.map((r) => r.version)).toEqual(readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort());
    const conn = { host: infra.pg.getHost(), port: infra.pg.getPort(), database: 'aether', user: 'aether_owner', password: infra.secrets.dbOwner };
    const again = await migrate(conn, MIGRATIONS_DIR);
    expect(again.applied).toEqual([]);
  });

  it('refuses to run if an applied migration was edited', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mig-'));
    for (const f of readdirSync(MIGRATIONS_DIR)) writeFileSync(join(dir, f), readFileSync(join(MIGRATIONS_DIR, f), 'utf8') + '\n-- edited\n');
    const conn = { host: infra.pg.getHost(), port: infra.pg.getPort(), database: 'aether', user: 'aether_owner', password: infra.secrets.dbOwner };
    await expect(migrate(conn, dir)).rejects.toThrow(/modified after being applied/);
  });

  it('Drizzle schema mirrors the SQL schema (no drift)', async () => {
    for (const table of Object.values(schema)) {
      const name = getTableName(table);
      const tableSchema = name === 'events' ? 'audit' : 'public';
      const { rows } = await infra.ownerPool.query<{ column_name: string }>(
        'SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2',
        [tableSchema, name],
      );
      const dbColumns = rows.map((r) => r.column_name).sort();
      const drizzleColumns = Object.values(getTableColumns(table)).map((c) => c.name).sort();
      expect({ table: name, columns: drizzleColumns }).toEqual({ table: name, columns: dbColumns });
    }
  });
});

describe('task schema (M2a)', () => {
  it('task_transitions is append-only for the app role', async () => {
    await expect(appPool.query(`UPDATE task_transitions SET reason = 'x'`)).rejects.toThrow(/permission denied/);
    await expect(appPool.query('DELETE FROM task_transitions')).rejects.toThrow(/permission denied/);
  });
});

describe('audit log (M1 AC: append-only + hash chain)', () => {
  it('rejects UPDATE, DELETE and TRUNCATE, even for the database owner', async () => {
    const audit = new AuditService(createDb(appPool));
    await audit.record({ actor: { type: 'system', component: 'test' }, action: 'test.seed' });
    for (const pool of [appPool, infra.ownerPool]) {
      await expect(pool.query(`UPDATE audit.events SET action = 'tampered'`)).rejects.toThrow();
      await expect(pool.query('DELETE FROM audit.events')).rejects.toThrow();
      await expect(pool.query('TRUNCATE audit.events')).rejects.toThrow();
    }
  });

  it('the app role has no UPDATE/DELETE privilege on the audit log at all', async () => {
    const { rows } = await infra.ownerPool.query(
      `SELECT privilege_type FROM information_schema.role_table_grants
       WHERE grantee = 'aether_app' AND table_schema = 'audit' AND table_name = 'events' ORDER BY 1`,
    );
    expect(rows.map((r) => r.privilege_type)).toEqual(['INSERT', 'SELECT']);
  });

  it('the hash chain verifies after 10,000 concurrent inserts', async () => {
    const audit = new AuditService(createDb(appPool));
    const N = 10_000;
    const CONCURRENCY = 25;
    let next = 0;
    await Promise.all(
      Array.from({ length: CONCURRENCY }, async () => {
        while (next < N) {
          const i = next++;
          await audit.record({ actor: { type: 'system', component: 'load-test' }, action: 'test.concurrent', data: { i, nested: { z: 1, a: [i] } } });
        }
      }),
    );
    const result = await audit.verify();
    expect(result.ok).toBe(true);
    expect(result.checked).toBeGreaterThanOrEqual(N);
  }, 600_000);

  it('verification detects tampering (simulated by a superuser bypassing the trigger)', async () => {
    const audit = new AuditService(createDb(appPool));
    const client = await infra.ownerPool.connect();
    try {
      await client.query('ALTER TABLE audit.events DISABLE TRIGGER audit_events_append_only');
      const { rows } = await client.query(`UPDATE audit.events SET data = '{"forged":true}' WHERE seq = (SELECT min(seq) + 5 FROM audit.events) RETURNING seq`);
      await client.query('ALTER TABLE audit.events ENABLE TRIGGER audit_events_append_only');
      const result = await audit.verify();
      expect(result.ok).toBe(false);
      expect(result.firstBrokenSeq).toBe(Number(rows[0].seq));
    } finally {
      client.release();
    }
  });
});

describe('memory schema (M2c)', () => {
  const vecLiteral = (hot: number) => `[${Array.from({ length: 1024 }, (_, i) => (i === hot ? 1 : 0)).join(',')}]`;

  it('a project-scope document needs a project (scope CHECK)', async () => {
    await expect(
      infra.ownerPool.query(
        `INSERT INTO memory_documents (id, scope, kind, title, body_md, source, content_sha256)
         VALUES (gen_random_uuid(), 'project', 'adr', 't', 'b', '{}', $1)`,
        ['a'.repeat(64)],
      ),
    ).rejects.toThrow(/check/i);
  });

  it('chunks store 1024-dim vectors and get a generated full-text column', async () => {
    const { rows: [doc] } = await infra.ownerPool.query(
      `INSERT INTO memory_documents (id, scope, kind, title, body_md, source, content_sha256)
       VALUES (gen_random_uuid(), 'organization', 'standard', 'Standards', 'Branches use kebab case', '{}', $1) RETURNING id`,
      ['b'.repeat(64)],
    );
    const { rows: [chunk] } = await infra.ownerPool.query(
      `INSERT INTO memory_chunks (id, document_id, scope, ordinal, content, token_count, embedding, embedding_model)
       VALUES (gen_random_uuid(), $1, 'organization', 0, 'Branches use kebab case', 5, $2, 'm') RETURNING tsv::text AS tsv`,
      [doc.id, vecLiteral(3)],
    );
    expect(chunk.tsv).toContain('branch');
    await expect(
      infra.ownerPool.query(
        `INSERT INTO memory_chunks (id, document_id, scope, ordinal, content, token_count, embedding, embedding_model)
         VALUES (gen_random_uuid(), $1, 'organization', 1, 'x', 1, '[1,2,3]', 'm')`,
        [doc.id],
      ),
    ).rejects.toThrow(/dimensions/i);
  });
});
