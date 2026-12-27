/**
 * M5c (IN-103): whether a pull request head needs a Security Engineer review (doc 05 §4 pr.opened: "diff touches
 * security-sensitive paths (auth, crypto, permissions, deps manifests, Dockerfiles, CI)"; §5.6: every DevOps PR;
 * doc 11: "Changes to dependency manifests automatically trigger a security review"). What cannot be read is
 * sensitive: a truncated diff, or one whose files cannot be named.
 */

const MANIFESTS = new Set([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'pyproject.toml', 'uv.lock',
  'poetry.lock', 'setup.py', 'setup.cfg', 'go.mod', 'go.sum', 'cargo.toml', 'cargo.lock', 'pom.xml', 'composer.json', 'composer.lock',
]);
const WORDS: readonly [RegExp, string][] = [
  [/^(auth\w*|login|logout|sessions?|oauth\w*|jwt|passport|passwords?|passwd)$/, 'auth'],
  [/^(permissions?|rbac|acls?|authz)$/, 'permissions'],
  [/^(crypto\w*|cipher\w*|encrypt\w*|decrypt\w*)$/, 'crypto'],
  [/^(secrets?|credentials?|tokens?|apikeys?)$/, 'secrets'],
];
// Final review C-1: the scanners' own suppression files (removed by the executor before a scan, but a change to them is
// still a change to what is scanned), and .gitattributes (export-ignore decides what the export contains).
const SCANNER_CONFIG = new Set(['.gitleaks.toml', '.gitleaksignore', '.semgrepignore', 'osv-scanner.toml', '.gitattributes']);
const ALLOW_MARKER = /gitleaks:allow|nosemgrep/;

function reasonsFor(path: string): string[] {
  const p = path.toLowerCase();
  const base = p.slice(p.lastIndexOf('/') + 1);
  const out: string[] = [];
  if (SCANNER_CONFIG.has(base)) out.push('scanner-config');
  if (/^(\.npmrc|\.yarnrc.*|pip\.conf|\.pypirc|\.pnpmfile\.c?js|pnpm-workspace\.yaml|uv\.toml)$/.test(base)) out.push('dependencies');
  if (p.startsWith('.yarn/plugins/') || p.startsWith('.yarn/releases/') || p.includes('/.yarn/plugins/') || p.includes('/.yarn/releases/')) {
    out.push('dependencies'); // IN-126: yarn runs these during an install or a lock
  }
  if (/^api[_-]?keys?$/.test(base.split('.')[0]!)) out.push('secrets');
  if (MANIFESTS.has(base) || /^requirements.*\.txt$/.test(base) || /^(pipfile|gemfile)(\.lock)?$/.test(base) || /^build\.gradle(\.kts)?$/.test(base)) {
    out.push('dependencies');
  }
  if (/^dockerfile/.test(base) || base.endsWith('.dockerfile') || /^(docker-)?compose[\w.-]*\.ya?ml$/.test(base)) out.push('container');
  if (p.startsWith('.github/') || p.startsWith('.circleci/') || ['.gitlab-ci.yml', 'jenkinsfile', 'azure-pipelines.yml'].includes(base)) out.push('ci');
  if (base.endsWith('.tf') || base.endsWith('.tfvars')) out.push('infrastructure');
  // Words of every path segment, the file name without its extensions included: `src/middleware/auth.ts` → auth.
  const words = p.split('/').flatMap((seg, i, all) => (i === all.length - 1 ? seg.split('.')[0]! : seg).split(/[^a-z0-9]+/));
  for (const [re, reason] of WORDS) if (words.some((w) => re.test(w))) out.push(reason);
  return out;
}

const unquote = (s: string): string =>
  s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1).replace(/\\(["\\])/g, '$1').replace(/\\t/g, '\t').replace(/\\n/g, '\n') : s;

/** Every path a unified diff touches (both sides of a rename), [] for an empty diff, null when none can be read. */
export function changedFiles(diff: string): string[] | null {
  if (!diff.trim()) return [];
  const files = new Set<string>();
  const strip = (raw: string, prefix: string) => {
    const v = unquote(raw.replace(/\t.*$/, ''));
    return v.startsWith(prefix) ? v.slice(prefix.length) : null;
  };
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const rest = line.slice('diff --git '.length);
      // Unquoted `a/P b/P` (same path on both sides): the middle space splits it, whatever spaces P holds.
      const half = (rest.length - 5) / 2;
      if (Number.isInteger(half) && rest.slice(0, 2) === 'a/' && rest.slice(3 + half, 5 + half) === 'b/' && rest.slice(2, 2 + half) === rest.slice(5 + half)) {
        files.add(rest.slice(2, 2 + half));
      } else {
        const quoted = rest.match(/^"a\/((?:[^"\\]|\\.)*)" "b\/((?:[^"\\]|\\.)*)"$/);
        if (quoted) for (const q of [quoted[1]!, quoted[2]!]) files.add(unquote(`"${q}"`));
      }
    } else if (line.startsWith('--- ')) {
      const v = strip(line.slice(4), 'a/');
      if (v) files.add(v);
    } else if (line.startsWith('+++ ')) {
      const v = strip(line.slice(4), 'b/');
      if (v) files.add(v);
    } else if (/^(rename|copy) (from|to) /.test(line)) {
      files.add(unquote(line.replace(/^(rename|copy) (from|to) /, '')));
    }
  }
  return files.size ? [...files] : null;
}

export function securitySensitive(diff: string, truncated: boolean, requiredRole: string | null): { sensitive: boolean; reasons: string[] } {
  const reasons = new Set<string>();
  if (requiredRole === 'devops') reasons.add('devops-task');
  if (truncated) reasons.add('diff-truncated');
  const files = changedFiles(diff);
  if (files === null) reasons.add('diff-unreadable');
  for (const f of files ?? []) for (const r of reasonsFor(f)) reasons.add(r);
  // An added line that tells a scanner to look away (final review C-1).
  if (diff.split('\n').some((l) => l.startsWith('+') && !l.startsWith('+++') && ALLOW_MARKER.test(l))) reasons.add('scanner-config');
  const list = [...reasons].sort();
  return { sensitive: list.length > 0, reasons: list };
}
