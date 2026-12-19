import { randomBytes } from 'node:crypto';
import { computeAuditHash, GENESIS_HASH, type AuditRecord } from '../../src/audit/audit-hash.js';
import { open, seal } from '../../src/auth/crypto-box.js';
import { base32Decode, base32Encode, generateTotpSecret, hotp, totp, verifyTotp } from '../../src/auth/totp.js';
import { canonicalJson } from '../../src/common/canonical-json.js';

describe('TOTP (RFC 6238 / RFC 4226)', () => {
  const rfcSecret = Buffer.from('12345678901234567890');

  it('matches RFC 6238 Appendix B SHA-1 test vectors (8 digits)', () => {
    const vectors: Array<[number, string]> = [
      [59, '94287082'],
      [1111111109, '07081804'],
      [1111111111, '14050471'],
      [1234567890, '89005924'],
      [2000000000, '69279037'],
    ];
    for (const [t, expected] of vectors) expect(hotp(rfcSecret, Math.floor(t / 30), 8)).toBe(expected);
  });

  it('round-trips base32', () => {
    const buf = randomBytes(20);
    expect(base32Decode(base32Encode(buf)).equals(buf)).toBe(true);
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI'); // RFC 4648 §10
  });

  it('verifies within ±1 step and rejects outside the window', () => {
    const secret = generateTotpSecret();
    const now = Date.UTC(2026, 11, 19, 12, 0, 0);
    expect(verifyTotp(secret, totp(secret, now), now)).toBe(true);
    expect(verifyTotp(secret, totp(secret, now - 30_000), now)).toBe(true);
    expect(verifyTotp(secret, totp(secret, now - 90_000), now)).toBe(false);
    expect(verifyTotp(secret, '12345', now)).toBe(false);
    expect(verifyTotp(secret, 'abcdef', now)).toBe(false);
  });
});

describe('sealed box (AES-256-GCM)', () => {
  const kek = randomBytes(32);

  it('round-trips', () => {
    expect(open(kek, seal(kek, 'JBSWY3DPEHPK3PXP', 'totp:u1'), 'totp:u1')).toBe('JBSWY3DPEHPK3PXP');
  });

  it('detects tampering, wrong key and wrong AAD (secret bound to its owner)', () => {
    const sealed = seal(kek, 'secret', 'totp:u1');
    const tampered = Buffer.from(sealed);
    tampered[tampered.length - 1]! ^= 0xff;
    expect(() => open(kek, tampered, 'totp:u1')).toThrow();
    expect(() => open(randomBytes(32), sealed, 'totp:u1')).toThrow();
    expect(() => open(kek, sealed, 'totp:u2')).toThrow();
  });
});

describe('canonical JSON + audit hash', () => {
  it('is independent of key order and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 1, e: 2 }] }, z: undefined })).toBe(canonicalJson({ a: { c: [3, { e: 2, f: 1 }], d: 2 }, b: 1 }));
  });

  const base: AuditRecord = {
    id: '0193f2c1-7b2a-7cc0-8f00-000000000001',
    occurredAt: new Date('2026-12-19T12:00:00.123Z'),
    actor: { type: 'human', userId: 'u1' },
    action: 'run.created',
    projectId: null,
    subjectType: 'agent_run',
    subjectId: 'r1',
    data: { a: 1 },
    traceId: null,
  };

  it('changes when any field or the previous hash changes', () => {
    const h = computeAuditHash(GENESIS_HASH, base);
    expect(computeAuditHash(GENESIS_HASH, { ...base })).toEqual(h);
    expect(computeAuditHash(GENESIS_HASH, { ...base, data: { a: 2 } })).not.toEqual(h);
    expect(computeAuditHash(GENESIS_HASH, { ...base, action: 'run.deleted' })).not.toEqual(h);
    expect(computeAuditHash(GENESIS_HASH, { ...base, occurredAt: new Date('2026-12-19T12:00:00.124Z') })).not.toEqual(h);
    expect(computeAuditHash(Buffer.alloc(32, 1), base)).not.toEqual(h);
  });
});
