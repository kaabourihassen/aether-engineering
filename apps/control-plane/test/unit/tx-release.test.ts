import { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createDb } from '../../src/database/database.module.js';

/**
 * M7c resilience: a client checked out while Postgres restarts can die before BEGIN. The transaction must still give
 * it back to the pool, or each restart leaks a slot until the pool is exhausted (and pool.end() never returns: the
 * resilience suite's teardown hung on exactly this).
 */
describe('a transaction whose BEGIN fails', () => {
  it('releases its client, discarding it, and rejects with the failed BEGIN', async () => {
    const lost = new Error('Connection terminated unexpectedly');
    const release = vi.fn();
    const client = { query: vi.fn(() => Promise.reject(lost)), release };
    const pool = new Pool();
    vi.spyOn(pool, 'connect').mockImplementation((() => Promise.resolve(client)) as never);
    const db = createDb(pool);

    const err = await db.transaction(() => Promise.resolve('never')).then(() => undefined, (e: unknown) => e as Error & { cause?: unknown });
    expect(err?.message).toMatch(/begin/);
    expect(err?.cause).toBe(lost);
    expect(release).toHaveBeenCalledTimes(1);
    expect(release.mock.calls[0]?.[0]).toBeInstanceOf(Error); // released with the error: the pool destroys the client
    await pool.end();
  });

  it('a failed body still rolls back and releases once; a committed one releases once without an error', async () => {
    const release = vi.fn();
    const sqls: string[] = [];
    const client = { query: vi.fn((q: { text?: string } | string) => { sqls.push(typeof q === 'string' ? q : q.text ?? ''); return Promise.resolve({ rows: [], rowCount: 0, command: '', fields: [] }); }), release };
    const pool = new Pool();
    vi.spyOn(pool, 'connect').mockImplementation((() => Promise.resolve(client)) as never);
    const db = createDb(pool);

    await expect(db.transaction(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(sqls).toEqual(['begin', 'rollback']);
    expect(release).toHaveBeenCalledTimes(1);
    expect(await db.transaction(() => Promise.resolve(7))).toBe(7);
    expect(sqls.slice(2)).toEqual(['begin', 'commit']);
    expect(release).toHaveBeenCalledTimes(2);
    expect(release.mock.calls[1]?.[0]).toBeUndefined();
    await pool.end();
  });
});
