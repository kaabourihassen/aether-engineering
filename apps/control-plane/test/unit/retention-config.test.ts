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

// M7b (U-16, IN-121): defaults of 90 days; a typo must not wipe the history (Review Focus 4).
describe('retention configuration', () => {
  it('defaults to the U-16 values', () => {
    const c = loadConfig(base);
    expect(c.RETENTION_RUN_EVENTS_DAYS).toBe(90);
    expect(c.RETENTION_ARTIFACTS_DAYS).toBe(90);
    expect(c.RETENTION_INTERVAL_MS).toBe(86_400_000);
  });

  it('refuses retention below 7 days and intervals Node cannot hold', () => {
    for (const key of ['RETENTION_RUN_EVENTS_DAYS', 'RETENTION_ARTIFACTS_DAYS']) {
      expect(() => loadConfig({ ...base, [key]: '0' })).toThrow();
      expect(() => loadConfig({ ...base, [key]: '6' })).toThrow();
      expect(() => loadConfig({ ...base, [key]: '7' })).not.toThrow();
    }
    expect(() => loadConfig({ ...base, RETENTION_INTERVAL_MS: String(2 ** 31) })).toThrow();
  });
});
