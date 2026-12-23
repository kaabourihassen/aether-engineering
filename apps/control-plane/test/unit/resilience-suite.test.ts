import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { checkLink, type TestLink } from './support/test-links.js';

/**
 * M7 AC 3 (IN-122): docs/testing/resilience.yaml is the resilience suite. Every injected failure of doc 14 §4 is in it,
 * in order, with the tests that prove the expected behaviour; CI runs them on every PR and every night, and
 * `scripts/nightly-streak.mjs` reports how many nightly runs in a row passed.
 */
interface Failure { id: string; failure: string; expected: string; tests: TestLink[] }
interface Suite { failures: Failure[] }

const root = join(import.meta.dirname, '..', '..', '..', '..');
const suitePath = join(root, 'docs', 'testing', 'resilience.yaml');

/** The injected failures of doc 14 §4's table, in order. */
function failuresFromDoc14(): string[] {
  const doc = readFileSync(join(root, 'docs', 'blueprint', '14-testing-strategy.md'), 'utf8');
  const section = doc.slice(doc.indexOf('## 4.'), doc.indexOf('## 5.'));
  return [...section.matchAll(/^\| ([^|]+?) \| [^|]+ \|$/gm)].map((m) => m[1]!).filter((f) => f !== 'Injected failure' && !/^-+$/.test(f));
}

describe('resilience suite (M7 AC 3)', () => {
  it('every doc 14 §4 failure is in the suite, in order', () => {
    expect(existsSync(suitePath)).toBe(true);
    const suite = parse(readFileSync(suitePath, 'utf8')) as Suite;
    expect(failuresFromDoc14()).toHaveLength(8);
    expect(suite.failures.map((f) => f.failure)).toEqual(failuresFromDoc14());
    expect(suite.failures.map((f) => f.id)).toEqual(suite.failures.map((_, i) => `R${i + 1}`));
  });

  it('every linked test exists under its name and runs in the CI job named', () => {
    const suite = parse(readFileSync(suitePath, 'utf8')) as Suite;
    const problems = suite.failures.flatMap((f) => (f.tests?.length ? f.tests.flatMap((l) => checkLink(l, root, `${f.id} "${f.failure}"`)) : [`${f.id}: no tests`]));
    expect(problems).toEqual([]);
  });

  it('CI runs nightly', () => {
    const ci = parse(readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8')) as { on: { schedule?: { cron: string }[]; workflow_dispatch?: unknown } };
    expect(ci.on.schedule?.[0]?.cron).toMatch(/^\d+ \d+ \* \* \*$/);
    expect('workflow_dispatch' in ci.on).toBe(true);
  });
});
