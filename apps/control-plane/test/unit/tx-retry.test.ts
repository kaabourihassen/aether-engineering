import { DatabaseError } from 'pg';
import { retryOnConflict } from '../../src/database/tx-retry.js';

const pgFailure = (code: string) => Object.assign(new DatabaseError('conflict', 0, 'error'), { code });

describe('retryOnConflict (review I2)', () => {
  it('re-runs a transaction that lost a deadlock or a serialization conflict', async () => {
    for (const code of ['40P01', '40001']) {
      let calls = 0;
      const result = await retryOnConflict(() => (++calls < 3 ? Promise.reject(new Error('wrapped', { cause: pgFailure(code) })) : Promise.resolve('ok')));
      expect([result, calls]).toEqual(['ok', 3]);
    }
  });
  it('gives up after the last attempt and passes other errors through at once', async () => {
    let calls = 0;
    await expect(retryOnConflict(() => (++calls, Promise.reject(pgFailure('40P01'))), 3)).rejects.toMatchObject({ code: '40P01' });
    expect(calls).toBe(3);
    calls = 0;
    await expect(retryOnConflict(() => (++calls, Promise.reject(pgFailure('23505'))))).rejects.toMatchObject({ code: '23505' });
    expect(calls).toBe(1);
  });
});
