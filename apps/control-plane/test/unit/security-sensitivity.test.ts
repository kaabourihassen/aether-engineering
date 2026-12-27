import { changedFiles, securitySensitive } from '../../src/quality/security-sensitivity.js';

/** M5c (IN-103; doc 05 §4 pr.opened, §5.6, doc 11 "dependency manifests trigger a security review"). */
const d = (...paths: string[]) => paths.map((p) => `diff --git a/${p} b/${p}\nindex 1..2 100644\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n+x\n`).join('');

describe('changedFiles', () => {
  it('reads every path, with spaces, renames, deletions and binaries', () => {
    const rename = 'diff --git a/src/old.ts b/src/new name.ts\nsimilarity index 90%\nrename from src/old.ts\nrename to src/new name.ts\n';
    const gone = 'diff --git a/x.ts b/x.ts\ndeleted file mode 100644\n--- a/x.ts\n+++ /dev/null\n';
    const binary = 'diff --git a/img/logo.png b/img/logo.png\nBinary files a/img/logo.png and b/img/logo.png differ\n';
    expect(changedFiles(d('src/a.ts', 'docs/read me.md') + rename + gone + binary)?.sort()).toEqual(
      ['docs/read me.md', 'img/logo.png', 'src/a.ts', 'src/new name.ts', 'src/old.ts', 'x.ts'],
    );
    expect(changedFiles('')).toEqual([]);
    expect(changedFiles('this is not a diff\n')).toBeNull();
  });
});

describe('securitySensitive', () => {
  const s = (diff: string, truncated = false, role: string | null = 'backend') => securitySensitive(diff, truncated, role);

  it('an auth middleware edit (M5 AC 5 fixture) is sensitive', () => {
    expect(s(d('src/middleware/auth.ts'))).toEqual({ sensitive: true, reasons: ['auth'] });
  });

  it('a new dependency (M5 AC 5 fixture) is sensitive', () => {
    expect(s(d('package.json', 'package-lock.json'))).toEqual({ sensitive: true, reasons: ['dependencies'] });
    for (const m of ['requirements-dev.txt', 'pyproject.toml', 'uv.lock', 'go.sum', 'Cargo.lock', 'Gemfile.lock', 'pnpm-lock.yaml', 'services/api/pom.xml']) {
      expect(s(d(m)).reasons).toContain('dependencies');
    }
  });

  it('crypto, permissions, secrets, containers, CI and infrastructure are sensitive', () => {
    expect(s(d('src/crypto/sign.ts')).reasons).toEqual(['crypto']);
    expect(s(d('src/rbac.ts', 'lib/permissions/check.py')).reasons).toEqual(['permissions']);
    expect(s(d('config/secrets.ts')).reasons).toEqual(['secrets']);
    expect(s(d('Dockerfile', 'infra/compose/docker-compose.yml')).reasons).toEqual(['container']);
    expect(s(d('.github/workflows/ci.yml')).reasons).toEqual(['ci']);
    expect(s(d('Jenkinsfile')).reasons).toEqual(['ci']);
    expect(s(d('deploy/main.tf')).reasons).toEqual(['infrastructure']);
  });

  it('an ordinary change is not', () => {
    expect(s(d('src/export.ts', 'README.md', 'src/oracle.ts'))).toEqual({ sensitive: false, reasons: [] });
    expect(s('')).toEqual({ sensitive: false, reasons: [] });
  });

  it('a truncated or unreadable diff, and every DevOps task, are sensitive (unknown is not safe)', () => {
    expect(s(d('src/export.ts'), true)).toEqual({ sensitive: true, reasons: ['diff-truncated'] });
    expect(s('garbage')).toEqual({ sensitive: true, reasons: ['diff-unreadable'] });
    expect(s(d('src/export.ts'), false, 'devops')).toEqual({ sensitive: true, reasons: ['devops-task'] });
  });
});

describe('securitySensitive: what the final review added (C-1, I-3)', () => {
  const s = (diff: string) => securitySensitive(diff, false, 'backend');

  it('scanner configuration, suppression markers and .gitattributes are sensitive', () => {
    for (const f of ['.gitleaks.toml', '.gitleaksignore', '.semgrepignore', 'pkg/osv-scanner.toml', '.gitattributes']) {
      expect(s(d(f)).reasons).toContain('scanner-config');
    }
    expect(s(fileLine('src/export.ts', 'const k = "x"; // gitleaks:allow')).reasons).toContain('scanner-config');
    expect(s(fileLine('src/export.py', 'run(cmd)  # nosemgrep')).reasons).toContain('scanner-config');
    expect(s(fileLine('src/export.ts', 'const ok = 1;')).reasons).toEqual([]);
  });

  it('package registry configuration is a dependency change; token and API key files are secrets', () => {
    for (const f of ['.npmrc', '.yarnrc.yml', 'pip.conf']) expect(s(d(f)).reasons).toContain('dependencies');
    // IN-126 review finding 4: config that runs code or redirects registries during an install or a lock.
    for (const f of ['.pnpmfile.cjs', 'pnpm-workspace.yaml', 'uv.toml', '.yarn/plugins/x.cjs', '.yarn/releases/yarn-4.cjs']) expect(s(d(f)).reasons).toContain('dependencies');
    expect(s(d('src/tokens.ts')).reasons).toEqual(['secrets']);
    expect(s(d('lib/api_key.py')).reasons).toEqual(['secrets']);
  });
});
const fileLine = (p: string, line: string) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1 +1,2 @@\n+${line}\n`;
