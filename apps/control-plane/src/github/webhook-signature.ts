import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * IN-76: GitHub's `X-Hub-Signature-256` is `sha256=` + the hex HMAC-SHA256 of the exact raw body. Compared in constant
 * time; anything else (missing, sha1=, wrong length, not hex) does not verify.
 */
export function verifySignature(secret: string, raw: Buffer, header: string | undefined): boolean {
  if (!header?.startsWith('sha256=')) return false;
  const given = header.slice('sha256='.length);
  if (!/^[0-9a-f]{64}$/i.test(given)) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(given, 'hex'));
}
