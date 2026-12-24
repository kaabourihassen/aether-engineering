import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Doc 13 TH11 (IN-120): CI and every platform image install from the lockfiles, never resolving afresh. */
const root = join(import.meta.dirname, '..', '..', '..', '..');
const FILES = ['.github/workflows/ci.yml', 'apps/control-plane/Dockerfile', 'apps/dashboard/Dockerfile', 'services/Dockerfile'];

export function unfrozen(text: string): string[] {
  const bad: string[] = [];
  for (const m of text.matchAll(/\bpnpm (?:install|i)\b[^\n]*/g)) if (!m[0].includes('--frozen-lockfile')) bad.push(m[0]);
  for (const m of text.matchAll(/\buv sync\b[^\n]*/g)) if (!/--frozen|--locked/.test(m[0])) bad.push(m[0]);
  // M7e: a global tool installs from its own lockfile under infra/tools (npm ci, or pip with --require-hashes), never
  // by name, so its dependencies are locked too.
  for (const m of text.matchAll(/\bnpm (?:install|i)\b[^\n]*/g)) bad.push(m[0]);
  for (const m of text.matchAll(/\b(?:uv )?pip install\b[^\n]*/g)) if (!m[0].includes('--require-hashes')) bad.push(m[0]);
  return bad;
}

describe('frozen installs (doc 13 TH11)', () => {
  it('flags an install that may resolve afresh', () => {
    expect(unfrozen('run: pnpm install\nrun: uv sync --all-packages')).toHaveLength(2);
    expect(unfrozen('run: pnpm install --frozen-lockfile\nRUN uv sync --frozen')).toEqual([]);
    expect(unfrozen('RUN npm install -g pnpm\nRUN pip install semgrep')).toHaveLength(2);
    // An exact version is not enough: the tool's own dependencies would still resolve afresh.
    expect(unfrozen('RUN npm install -g pnpm@10.34.10\nRUN uv pip install "semgrep==${V}"')).toHaveLength(2);
    expect(unfrozen('RUN npm ci --prefix /opt/pnpm\nRUN uv pip install --require-hashes -r requirements.txt')).toEqual([]);
  });

  it('CI and the platform images install only from the lockfiles', () => {
    const found = FILES.flatMap((f) => unfrozen(readFileSync(join(root, f), 'utf8')).map((l) => `${f}: ${l}`));
    expect(found).toEqual([]);
    // Each file installs something, so the check above is not vacuous.
    for (const f of FILES) expect(readFileSync(join(root, f), 'utf8'), f).toMatch(/pnpm install|uv sync/);
  });

  it('every image that installs the workspace has its dependency patches (pnpm-workspace patchedDependencies)', () => {
    const patches = /patchedDependencies:\n((?:\s+.+\n?)+)/.exec(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8'));
    expect(patches, 'drizzle-orm is patched (M7c: release a client whose BEGIN failed)').not.toBeNull();
    expect(patches![1]).toMatch(/drizzle-orm@[\d.]+: patches\/drizzle-orm@[\d.]+\.patch/);
    for (const app of ['control-plane', 'dashboard']) {
      const df = readFileSync(join(root, 'apps', app, 'Dockerfile'), 'utf8');
      const copy = df.indexOf('COPY patches ./patches');
      expect(copy, `${app}: COPY patches`).toBeGreaterThan(-1);
      expect(copy, `${app}: before the install`).toBeLessThan(df.indexOf('pnpm install --frozen-lockfile'));
    }
  });

  it('each global tool has a lockfile pinned to the version its image expects (M7e)', () => {
    const lock = (tool: string) => JSON.parse(readFileSync(join(root, 'infra', 'tools', tool, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { version?: string; integrity?: string }>;
    };
    const pnpm = lock('pnpm').packages['node_modules/pnpm']!;
    expect(pnpm.version).toBe(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).packageManager.replace('pnpm@', ''));
    expect(pnpm.integrity).toMatch(/^sha512-/);
    const services = readFileSync(join(root, 'services', 'Dockerfile'), 'utf8');
    const claude = lock('claude-code').packages['node_modules/@anthropic-ai/claude-code']!;
    expect(claude.version).toBe(/ARG CLAUDE_CODE_VERSION=(\S+)/.exec(services)?.[1]);
    for (const [path, p] of Object.entries(lock('claude-code').packages)) if (path) expect(p.integrity, path).toMatch(/^sha512-/);
    const semgrep = readFileSync(join(root, 'infra', 'tools', 'semgrep', 'requirements.txt'), 'utf8');
    expect(semgrep).toContain(`semgrep==${/ARG SEMGREP_VERSION=(\S+)/.exec(services)?.[1]}`);
    // Every requirement carries a hash (pip refuses the file otherwise, but say so here).
    const reqs = semgrep.split(/\n(?=\S)/).filter((r) => /^[a-z0-9]/i.test(r));
    expect(reqs.length).toBeGreaterThan(5);
    for (const r of reqs) expect(r, r.split('\n')[0]).toMatch(/--hash=sha256:[0-9a-f]{64}/);
  });

  it('gitleaks and osv-scanner build from their locked Go modules at the versions the image names (M7e)', () => {
    const services = readFileSync(join(root, 'services', 'Dockerfile'), 'utf8');
    for (const [tool, mod, arg] of [
      ['gitleaks', 'github.com/zricethezav/gitleaks/v8', 'GITLEAKS_VERSION'],
      ['osv-scanner', 'github.com/google/osv-scanner/v2', 'OSV_SCANNER_VERSION'],
    ] as const) {
      const gomod = readFileSync(join(root, 'infra', 'tools', tool, 'go.mod'), 'utf8');
      const want = new RegExp(`ARG ${arg}=(\\S+)`).exec(services)?.[1];
      expect(gomod, tool).toContain(`${mod} v${want}`);
      expect(readFileSync(join(root, 'infra', 'tools', tool, 'go.sum'), 'utf8'), tool).toContain(`${mod} v${want} h1:`);
      // Built with the module's go.sum and nothing fetched beyond it; no release binary downloaded.
      expect(services).toContain(`COPY infra/tools/${tool} /src/${tool}`);
    }
    expect(services).toMatch(/go build -mod=readonly/);
    expect(services).not.toMatch(/releases\/download/);
  });
});
