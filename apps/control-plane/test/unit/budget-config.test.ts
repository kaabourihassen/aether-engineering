import { generateKeyPairSync } from 'node:crypto';
import { loadConfig } from '../../src/config/config.js';

const base = {
  KEK: Buffer.alloc(32, 1).toString('base64'),
  RUNTIME_SERVICE_TOKEN: 'r'.repeat(40),
  EXECUTOR_SERVICE_TOKEN: 'e'.repeat(40),
  DB_PASSWORD: 'db-password-123',
  TOKEN_SIGNING_KEY: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  EVIDENCE_SIGNING_KEY: 'evidence-key-123456',
};

// M7c (TH10, U-15): budgets default to $25 per task and $300 per project per month; there is no unlimited budget.
describe('budget configuration', () => {
  it('defaults to the U-15 values', () => {
    const c = loadConfig(base);
    expect(c.BUDGET_TASK_USD_DEFAULT).toBe(25);
    expect(c.BUDGET_PROJECT_MONTHLY_USD_DEFAULT).toBe(300);
  });

  it('refuses a zero or negative default', () => {
    for (const key of ['BUDGET_TASK_USD_DEFAULT', 'BUDGET_PROJECT_MONTHLY_USD_DEFAULT']) {
      expect(() => loadConfig({ ...base, [key]: '0' })).toThrow();
      expect(() => loadConfig({ ...base, [key]: '-5' })).toThrow();
      expect(() => loadConfig({ ...base, [key]: '12.5' })).not.toThrow();
    }
  });
});
