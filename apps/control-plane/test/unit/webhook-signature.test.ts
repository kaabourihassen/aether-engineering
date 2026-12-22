import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifySignature } from '../../src/github/webhook-signature.js';

const secret = 'a-webhook-secret-of-some-length';
const raw = Buffer.from('{"action":"created","installation":{"id":1}}');
const sign = (body: Buffer, key = secret) => `sha256=${createHmac('sha256', key).update(body).digest('hex')}`;

describe('webhook signatures (IN-76)', () => {
  it('a valid sha256 signature verifies', () => {
    expect(verifySignature(secret, raw, sign(raw))).toBe(true);
  });

  it('a wrong, truncated, sha1= or missing signature does not', () => {
    expect(verifySignature(secret, raw, sign(raw, 'another-secret-entirely'))).toBe(false);
    expect(verifySignature(secret, raw, sign(raw).slice(0, -2))).toBe(false);
    expect(verifySignature(secret, raw, `sha1=${createHmac('sha1', secret).update(raw).digest('hex')}`)).toBe(false);
    expect(verifySignature(secret, raw, undefined)).toBe(false);
    expect(verifySignature(secret, raw, '')).toBe(false);
    expect(verifySignature(secret, raw, 'sha256=zz')).toBe(false);
  });

  it('the same JSON with different whitespace does not verify against the original signature', () => {
    const reformatted = Buffer.from(JSON.stringify(JSON.parse(raw.toString()), null, 2));
    expect(verifySignature(secret, reformatted, sign(raw))).toBe(false);
  });
});
