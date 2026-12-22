import { createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from '@aether/contracts';

const HEX64 = /^[0-9a-f]{64}$/;

/** doc 07 §6: HMAC-SHA256 over the canonical JSON of the record without `executorSignature`; compared in constant time. */
export function verifyEvidenceSignature<T extends { executorSignature: string }>(key: Buffer, record: T): boolean {
  if (!HEX64.test(record.executorSignature)) return false;
  const { executorSignature, ...unsigned } = record;
  const expected = createHmac('sha256', key).update(canonicalJson(unsigned)).digest();
  return timingSafeEqual(expected, Buffer.from(executorSignature, 'hex'));
}
