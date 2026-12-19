import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertContract, ContractViolationError, validatorFor, type ContractName } from '../src/index.js';

interface Fixture {
  contract: ContractName;
  payload: unknown;
  reason?: string;
}
const fixtures = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'contract-fixtures.json'), 'utf8')) as {
  valid: Fixture[];
  invalid: Fixture[];
};

describe('contracts (shared fixtures)', () => {
  it.each(fixtures.valid.map((f) => [f.contract, f] as const))('accepts valid %s', (_name, f) => {
    const validate = validatorFor(f.contract);
    expect(validate(f.payload), JSON.stringify(validate.errors)).toBe(true);
  });

  it.each(fixtures.invalid.map((f) => [`${f.contract}: ${f.reason}`, f] as const))('rejects %s', (_name, f) => {
    expect(validatorFor(f.contract)(f.payload)).toBe(false);
  });

  it('assertContract throws a typed error listing the violations', () => {
    expect(() => assertContract('AgentRunJob', { schemaVersion: '1' })).toThrow(ContractViolationError);
  });
});
