import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { findSecrets, findSecretsIn, SECRET_PATTERNS } from '../src/index.js';

// Samples are assembled at runtime: no fixture in the repository holds a provider-format key.
const x = (n: number) => 'x'.repeat(n);
const SAMPLES: Record<string, string> = {
  'pem-private-key': ['-----BEGIN', 'PRIVATE KEY-----\nMIIabc\n-----END', 'PRIVATE KEY-----'].join(' '),
  'github-token': 'gh' + 'p_' + 'A'.repeat(36),
  'github-pat': 'github' + '_pat_' + 'B'.repeat(30),
  'anthropic-key': 'sk-' + 'ant-' + x(24),
  'openai-style-key': 'sk-' + 'C'.repeat(30),
  'aws-access-key-id': 'AK' + 'IA' + 'D'.repeat(16),
  jwt: 'ey' + 'J' + x(10) + '.ey' + 'J' + x(10) + '.' + x(12),
  'argon2-hash': '$argon' + '2id$v=19$m=65536,t=3,p=4$abc',
  'otpauth-uri': 'otp' + 'auth://totp/aether?secret=ABC',
  'bearer-header': 'Bear' + 'er ' + randomBytes(24).toString('base64url'),
};

describe('secret scan (M6 AC 4, doc 13 TH7)', () => {
  it('has a sample for every pattern', () => {
    expect(SECRET_PATTERNS.map((p) => p.name).sort()).toEqual(Object.keys(SAMPLES).sort());
  });

  it.each(Object.entries(SAMPLES))('flags %s', (name, sample) => {
    expect(findSecrets(`before ${sample} after`)).toContain(name);
  });

  it('ignores digests, uuids and ids', () => {
    const text = `${'a'.repeat(64)} ${randomUUID()} ${randomBytes(32).toString('base64url')} sha256:${'f'.repeat(64)}`;
    expect(findSecrets(text)).toEqual([]);
  });

  it('flags known values, also JSON-escaped, never echoing them', () => {
    const known = 'line1\nline2-secret';
    const hits = findSecrets(JSON.stringify({ k: known }), [known]);
    expect(hits).toEqual(['known:line…']);
    expect(hits.join()).not.toContain('line2');
  });

  it('reports the JSON path of the string holding the value', () => {
    const known = 'line1-secret-value';
    expect(findSecretsIn({ a: [{ b: 'x' + known }], c: 'clean' }, [known])).toEqual(['$.a[0].b: known:line…']);
  });

  it('ignores short known values', () => {
    expect(findSecrets('abc1234 is here', ['abc1234'])).toEqual([]);
  });
});
