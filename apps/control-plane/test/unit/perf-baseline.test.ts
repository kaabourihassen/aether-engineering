import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
// @ts-expect-error -- a plain .mjs script, no type declarations
import { compare, summarize } from '../../../../scripts/perf-baseline.mjs';

/** M7e (M7 scope "performance baseline"): figures are measured on a live stack in CI, never written by hand. */
const root = join(import.meta.dirname, '..', '..', '..', '..');

describe('performance baseline (M7e)', () => {
  it('percentiles use the nearest-rank method', () => {
    const s = summarize([5, 1, 4, 2, 3, 10, 9, 8, 7, 6]);
    expect(s).toEqual({ n: 10, p50: 5, p95: 10, max: 10 });
    expect(summarize([7])).toEqual({ n: 1, p50: 7, p95: 7, max: 7 });
    expect(() => summarize([])).toThrow(/no samples/);
  });

  it('a figure above its ceiling fails; a figure without one is only recorded', () => {
    const measured = { 'GET /api/v1/health': { n: 200, p50: 2, p95: 5, max: 9 }, 'echo run turnaround': { n: 20, p50: 400, p95: 900, max: 1000 } };
    expect(compare(measured, { ceilings: { 'GET /api/v1/health': { p95: 50 } } })).toEqual([]);
    expect(compare(measured, { ceilings: { 'GET /api/v1/health': { p95: 4 } } })).toEqual(['GET /api/v1/health p95 5 ms > ceiling 4 ms']);
    // A ceiling for a figure that was not measured is itself a failure: the measurement silently stopped.
    expect(compare(measured, { ceilings: { 'GET /api/v1/gone': { p95: 4 } } })).toEqual(['GET /api/v1/gone: not measured']);
  });

  it('the committed baseline names its CI run and keeps each ceiling 10× its measured p95, at least 50 ms', () => {
    const b = JSON.parse(readFileSync(join(root, 'docs', 'testing', 'performance-baseline.json'), 'utf8')) as {
      measuredIn: string; figures: Record<string, { p95: number }>; ceilings: Record<string, { p95: number }>;
    };
    expect(b.measuredIn).toMatch(/^https:\/\/github\.com\/.+\/actions\/runs\/\d+$/);
    expect(Object.keys(b.ceilings).sort()).toEqual(Object.keys(b.figures).sort());
    for (const [k, f] of Object.entries(b.figures)) expect(b.ceilings[k]!.p95, k).toBe(Math.max(50, Math.ceil(f.p95 * 10)));
  });

  it('CI measures the baseline on a live stack with the echo agent', () => {
    const ci = parse(readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8')) as { jobs: Record<string, { steps: { run?: string }[] }> };
    const job = ci.jobs['performance-baseline'];
    expect(job, 'job performance-baseline').toBeDefined();
    const run = job!.steps.map((s) => s.run ?? '').join('\n');
    expect(run).toMatch(/up -d[^\n]*--wait[^\n]*control-plane/);
    expect(run).toMatch(/up -d[^\n]*--wait[^\n]*agent-runtime/);
    expect(run).toMatch(/node scripts\/perf-baseline\.mjs/);
  });
});
