import { readFileSync } from 'node:fs';
import type { TestRunRecord } from '@aether/contracts';
import { describe, expect, it } from 'vitest';
import { verifyEvidenceSignature } from '../../src/evidence/signature.js';

const VECTOR = JSON.parse(
  readFileSync(new URL('../../../../packages/contracts/fixtures/evidence-signature.json', import.meta.url), 'utf8'),
) as { key: string; record: Omit<TestRunRecord, 'executorSignature'>; signature: string };
const key = Buffer.from(VECTOR.key, 'utf8');
const signed: TestRunRecord = { ...VECTOR.record, executorSignature: VECTOR.signature };

describe('verifyEvidenceSignature (doc 07 §6)', () => {
  it('accepts the shared vector the executor signs', () => {
    expect(verifyEvidenceSignature(key, signed)).toBe(true);
  });

  it('refuses a one-character change to a field, the signature, or the key', () => {
    expect(verifyEvidenceSignature(key, { ...signed, suite: `${signed.suite}x` })).toBe(false);
    expect(verifyEvidenceSignature(key, { ...signed, exitCode: signed.exitCode + 1 })).toBe(false);
    const flipped = (signed.executorSignature[0] === 'a' ? 'b' : 'a') + signed.executorSignature.slice(1);
    expect(verifyEvidenceSignature(key, { ...signed, executorSignature: flipped })).toBe(false);
    expect(verifyEvidenceSignature(Buffer.from('other-key'), signed)).toBe(false);
  });

  it('refuses a malformed signature without throwing', () => {
    expect(verifyEvidenceSignature(key, { ...signed, executorSignature: 'abc' })).toBe(false);
  });
});
