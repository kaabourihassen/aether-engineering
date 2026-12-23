import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/config.js';

const base = {
  KEK: Buffer.alloc(32, 1).toString('base64'),
  RUNTIME_SERVICE_TOKEN: 'r'.repeat(40),
  EXECUTOR_SERVICE_TOKEN: 'e'.repeat(40),
  DB_PASSWORD: 'db-password-123',
  TOKEN_SIGNING_KEY: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  EVIDENCE_SIGNING_KEY: 'evidence-key-123456',
};
const appKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

describe('GitHub App configuration (IN-72)', () => {
  it('is null when nothing is set', () => {
    expect(loadConfig({ ...base }).github).toBeNull();
  });

  it('is complete with the App id, slug, key and webhook secret', () => {
    const c = loadConfig({ ...base, GITHUB_APP_ID: '123', GITHUB_APP_SLUG: 'aether-test', GITHUB_APP_PRIVATE_KEY: appKey, GITHUB_WEBHOOK_SECRET: 'w'.repeat(40) });
    expect(c.github).toMatchObject({ appId: 123, slug: 'aether-test', apiUrl: 'https://api.github.com', webhookSecret: 'w'.repeat(40) });
    expect(c.github?.privateKeyPem).toContain('PRIVATE KEY');
  });

  it('treats empty variables (compose defaults) as unset', () => {
    expect(loadConfig({ ...base, GITHUB_APP_ID: '', GITHUB_APP_SLUG: '', GITHUB_WEBHOOK_SECRET: 'w'.repeat(40) }).github).toBeNull();
  });

  it('refuses a partial configuration', () => {
    expect(() => loadConfig({ ...base, GITHUB_APP_ID: '123' })).toThrow('GitHub App configuration is incomplete');
  });

  it('treats an empty key file as unset', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
    writeFileSync(join(dir, 'key'), '');
    writeFileSync(join(dir, 'hook'), 'w'.repeat(40));
    expect(loadConfig({ ...base, GITHUB_APP_PRIVATE_KEY_FILE: join(dir, 'key'), GITHUB_WEBHOOK_SECRET_FILE: join(dir, 'hook') }).github).toBeNull();
  });

  it('uses GITHUB_API_URL when given', () => {
    const c = loadConfig({ ...base, GITHUB_APP_ID: '9', GITHUB_APP_SLUG: 's', GITHUB_APP_PRIVATE_KEY: appKey, GITHUB_WEBHOOK_SECRET: 'w'.repeat(40), GITHUB_API_URL: 'http://127.0.0.1:9999' });
    expect(c.github?.apiUrl).toBe('http://127.0.0.1:9999');
  });
});

describe('previous values during a rotation (M7d, IN-123)', () => {
  const ed = () => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  it('an empty previous value means none', () => {
    const c = loadConfig({ ...base, KEK_PREVIOUS: '', TOKEN_SIGNING_KEY_PREVIOUS: '', EVIDENCE_SIGNING_KEY_PREVIOUS: '' });
    expect([c.kekPrevious, c.tokenSigningKeyPreviousPem, c.evidenceSigningKeyPrevious]).toEqual([undefined, undefined, undefined]);
  });

  it('a previous value is parsed like the current one', () => {
    const c = loadConfig({ ...base, KEK_PREVIOUS: Buffer.alloc(32, 2).toString('base64'), TOKEN_SIGNING_KEY_PREVIOUS: ed(), EVIDENCE_SIGNING_KEY_PREVIOUS: 'old-evidence-key-1234' });
    expect(c.kekPrevious?.equals(Buffer.alloc(32, 2))).toBe(true);
    expect(c.tokenSigningKeyPreviousPem).toContain('PRIVATE KEY');
    expect(c.evidenceSigningKeyPrevious).toBe('old-evidence-key-1234');
  });

  it('refuses a malformed previous KEK or signing key', () => {
    expect(() => loadConfig({ ...base, KEK_PREVIOUS: Buffer.alloc(16).toString('base64') })).toThrow('KEK_PREVIOUS must be 32 bytes');
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(() => loadConfig({ ...base, TOKEN_SIGNING_KEY_PREVIOUS: rsa })).toThrow('TOKEN_SIGNING_KEY_PREVIOUS must be an Ed25519 private key');
  });

  it('the previous webhook secret travels with the GitHub configuration', () => {
    const c = loadConfig({ ...base, GITHUB_APP_ID: '1', GITHUB_APP_SLUG: 's', GITHUB_APP_PRIVATE_KEY: appKey, GITHUB_WEBHOOK_SECRET: 'w'.repeat(40), GITHUB_WEBHOOK_SECRET_PREVIOUS: 'o'.repeat(40) });
    expect(c.github?.webhookSecretPrevious).toBe('o'.repeat(40));
    expect(() => loadConfig({ ...base, GITHUB_APP_ID: '1', GITHUB_APP_SLUG: 's', GITHUB_APP_PRIVATE_KEY: appKey, GITHUB_WEBHOOK_SECRET: 'w'.repeat(40), GITHUB_WEBHOOK_SECRET_PREVIOUS: 'short' }))
      .toThrow('GITHUB_WEBHOOK_SECRET_PREVIOUS must be at least 20 characters');
  });
});
