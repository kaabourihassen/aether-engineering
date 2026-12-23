import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// M6 AC 1: "no mocks in production build". Production sources never reach test doubles, and the built bundle carries
// no mock service worker.
const root = join(import.meta.dirname, '..');
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });

describe('no mocks in the production build (M6 AC 1)', () => {
  it('production sources import no mocks, fixtures or test helpers', () => {
    const offenders: string[] = [];
    for (const file of walk(join(root, 'src')).filter((f) => /\.(ts|tsx)$/.test(f) && !f.endsWith('.d.ts'))) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
        if (/^msw\b|(^|\/)test\/|fixtures|mock/i.test(m[1]!)) offenders.push(`${relative(root, file)}: ${m[1]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // CI runs this after `pnpm build` with REQUIRE_DIST=1 (ci.yml, node job), where a missing bundle is a failure.
  it.skipIf(!process.env.REQUIRE_DIST && !existsSync(join(root, 'dist', 'assets')))('the built bundle carries no MSW', () => {
    expect(existsSync(join(root, 'dist', 'assets')), 'dist/assets: run pnpm build first').toBe(true);
    const assets = walk(join(root, 'dist'));
    expect(assets.filter((f) => f.endsWith('mockServiceWorker.js'))).toEqual([]);
    for (const f of assets.filter((a) => a.endsWith('.js'))) expect(readFileSync(f, 'utf8'), relative(root, f)).not.toMatch(/\bmsw\b|setupWorker|mockServiceWorker/);
  });
});
