import { generateKeyPairSync } from 'node:crypto';
import { AuditChainVerifier } from '../../src/audit/chain-verifier.js';
import type { AuditService, AuditVerification } from '../../src/audit/audit.service.js';
import { loadConfig } from '../../src/config/config.js';

/** Doc 13 TH12 (IN-120): the schedule. The verification itself runs against Postgres in audit-verifier.test.ts. */
function fakeAudit(result: AuditVerification, opts: { recordFails?: boolean } = {}) {
  const calls = { verify: 0, recorded: [] as unknown[] };
  const audit = {
    verify: () => (calls.verify++, Promise.resolve(result)),
    record: (input: unknown) => {
      if (opts.recordFails) return Promise.reject(new Error('db down'));
      calls.recorded.push(input);
      return Promise.resolve('id');
    },
  } as unknown as AuditService;
  return { audit, calls };
}
const base = {
  KEK: Buffer.alloc(32, 1).toString('base64'),
  RUNTIME_SERVICE_TOKEN: 'r'.repeat(40),
  EXECUTOR_SERVICE_TOKEN: 'e'.repeat(40),
  DB_PASSWORD: 'db-password-123',
  TOKEN_SIGNING_KEY: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  EVIDENCE_SIGNING_KEY: 'evidence-key-123456',
};
const config = (env: Record<string, string> = {}) => loadConfig({ ...base, BACKGROUND_JOBS: 'true', ...env });

describe('audit chain verifier schedule', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('verifies shortly after start, so a stack restarted daily is still verified', async () => {
    const { audit, calls } = fakeAudit({ ok: true, checked: 3 });
    const v = new AuditChainVerifier(config(), audit);
    v.onModuleInit();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls.verify).toBe(1);
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(calls.verify).toBe(2);
    v.onApplicationShutdown();
  });

  it('refuses an interval Node timers cannot hold', () => {
    expect(() => config({ AUDIT_VERIFY_INTERVAL_MS: String(7 * 86_400_000) })).not.toThrow();
    expect(() => config({ AUDIT_VERIFY_INTERVAL_MS: String(2 ** 31) })).toThrow();
  });

  it('logs a broken chain even when recording the result fails', async () => {
    const { audit } = fakeAudit({ ok: false, checked: 2, firstBrokenSeq: 3 }, { recordFails: true });
    const v = new AuditChainVerifier(config(), audit);
    const errors: string[] = [];
    (v as unknown as { logger: { error: (m: string) => void } }).logger = { error: (m: string) => void errors.push(m) };
    await v.tick();
    expect(errors.some((e) => e.startsWith('audit.chain_broken'))).toBe(true);
  });
});
