import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../src/canonical-json.js';

/** The executor (Python) signs TestRunRecords; the control plane (TS) verifies them. Both must agree byte for byte. */
const vector = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'evidence-signature.json'), 'utf8')) as {
  key: string; record: Record<string, unknown>; canonical: string; signature: string;
};

describe('evidence signature vector', () => {
  it('canonical JSON matches the executor byte for byte', () => {
    expect(canonicalJson(vector.record)).toBe(vector.canonical);
  });
  it('HMAC-SHA256 over the canonical form gives the shared signature', () => {
    expect(createHmac('sha256', vector.key).update(canonicalJson(vector.record)).digest('hex')).toBe(vector.signature);
  });
});
