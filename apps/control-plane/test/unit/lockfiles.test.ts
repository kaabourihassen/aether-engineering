import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Doc 13 TH11 (IN-120): CI and every platform image install from the lockfiles, never resolving afresh. */
const root = join(import.meta.dirname, '..', '..', '..', '..');
const FILES = ['.github/workflows/ci.yml', 'apps/control-plane/Dockerfile', 'apps/dashboard/Dockerfile', 'services/Dockerfile'];

export function unfrozen(text: string): string[] {
  const bad: string[] = [];
  for (const m of text.matchAll(/\bpnpm (?:install|i)\b[^\n]*/g)) if (!m[0].includes('--frozen-lockfile')) bad.push(m[0]);
  for (const m of text.matchAll(/\buv sync\b[^\n]*/g)) if (!/--frozen|--locked/.test(m[0])) bad.push(m[0]);
  // A global tool install is allowed only at an exact version (its own dependencies are not locked: see the matrix).
  for (const m of text.matchAll(/\b(?:npm install|pip install|uv pip install)\b[^\n]*/g)) if (!/@\$?\{?[\w.]*\d|@\$\{\w+\}|==/.test(m[0])) bad.push(m[0]);
  return bad;
}

describe('frozen installs (doc 13 TH11)', () => {
  it('flags an install that may resolve afresh', () => {
    expect(unfrozen('run: pnpm install\nrun: uv sync --all-packages')).toHaveLength(2);
    expect(unfrozen('run: pnpm install --frozen-lockfile\nRUN uv sync --frozen')).toEqual([]);
    expect(unfrozen('RUN npm install -g pnpm\nRUN pip install semgrep')).toHaveLength(2);
    expect(unfrozen('RUN npm install -g pnpm@10.34.10\nRUN uv pip install "semgrep==${V}"')).toEqual([]);
  });

  it('CI and the platform images install only from the lockfiles', () => {
    const found = FILES.flatMap((f) => unfrozen(readFileSync(join(root, f), 'utf8')).map((l) => `${f}: ${l}`));
    expect(found).toEqual([]);
    // Each file installs something, so the check above is not vacuous.
    for (const f of FILES) expect(readFileSync(join(root, f), 'utf8'), f).toMatch(/pnpm install|uv sync/);
  });
});
