#!/usr/bin/env node
// M7e (M7 AC 6): gates one image's grype scan. A HIGH or CRITICAL finding blocks unless
//   - it is in an OS package (deb, apk) the distribution has not fixed (not-fixed, wont-fix): there is nothing to
//     install, so it is reported (the full scan report ships with the release), not blocking. Once a fix ships, it blocks;
//   - it is a binary-classifier match that duplicates a Debian package of the same upstream version in the same image
//     (Debian backports fixes without changing the upstream version, so the bare binary match is a false positive), or
//   - docs/security/vuln-triage.yaml resolves it for this image: not-affected with a reason, or an accepted risk the
//     PO signed, and not past its expiry date.
// Usage: node scripts/vuln-gate.mjs --image <name> --grype <grype.json> --sbom <syft.json> [--triage <yaml>]
import { appendFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The images compose builds (aether/<name>), each scanned by the CI job supply-chain. */
export const SCANNED_IMAGES = Object.freeze([
  'control-plane', 'agent-runtime', 'executor', 'egress-proxy', 'dashboard', 'sandbox-node', 'sandbox-python', 'sandbox-polyglot',
]);
const BLOCKING = new Set(['Critical', 'High']);
const OS_PACKAGES = new Set(['deb', 'apk']);
const NO_DISTRO_FIX = new Set(['not-fixed', 'wont-fix']);
const SIGNOFF = /^.+, \d{4}-\d{2}-\d{2}$/;
const MAX_TRIAGE_DAYS = 92;
// A Debian duplicate must sit where dpkg installs: a copy under /usr/local, /opt, a venv or node_modules is vendored.
const SYSTEM_PATH = /^\/(usr\/)?(lib|lib64|libexec|bin|sbin)\//;
const VENDORED = /^\/usr\/local\/|\/site-packages\/|\/node_modules\//;

/** "1:2.38.1-5+deb12u4" → "2.38.1": drop the epoch and the Debian revision. */
const upstream = (v) => v.replace(/^\d+:/, '').replace(/-[^-]*$/, '');

function triageProblem(e, today) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(e.expires ?? ''))) return 'triage entry has no expires date';
  if (String(e.expires) < today) return `triage entry expired on ${e.expires}`;
  const days = (Date.parse(String(e.expires)) - Date.parse(today)) / 86_400_000;
  if (days > MAX_TRIAGE_DAYS) return `triage entry expires ${e.expires}, more than ${MAX_TRIAGE_DAYS} days ahead`;
  if (e.kind === 'not-affected') return String(e.reason ?? '').trim().length >= 40 ? null : 'not-affected needs a reason (40+ characters)';
  if (e.kind === 'accepted-risk') return SIGNOFF.test(String(e.signoff ?? '')) ? null : 'accepted-risk needs the PO signoff ("<name>, <YYYY-MM-DD>")';
  return `unknown triage kind ${e.kind}`;
}

export function gate({ image, grype, sbom, triage, today }) {
  if (!SCANNED_IMAGES.includes(image)) throw new Error(`unknown image ${image}`);
  if (!grype || !Array.isArray(grype.matches)) throw new Error(`${image}: no grype matches array (the scan did not run?)`);
  if (!sbom || !Array.isArray(sbom.artifacts) || sbom.artifacts.length === 0) throw new Error(`${image}: empty SBOM`);
  const debs = sbom.artifacts.filter((a) => a.type === 'deb');
  const entries = triage?.entries ?? [];
  const out = { blocking: [], duplicates: [], triaged: [], unfixed: [] };
  for (const m of grype.matches) {
    const a = m.artifact;
    const f = { id: m.vulnerability.id, severity: m.vulnerability.severity, name: a.name, version: a.version, type: a.type, path: a.locations?.[0]?.path ?? '' };
    if (!BLOCKING.has(f.severity)) continue;
    if (OS_PACKAGES.has(f.type) && NO_DISTRO_FIX.has(m.vulnerability.fix?.state)) {
      out.unfixed.push({ ...f, why: `the distribution has no fix (${m.vulnerability.fix.state})` });
      continue;
    }
    if (f.type === 'binary' && SYSTEM_PATH.test(f.path) && !VENDORED.test(f.path) && debs.some((d) => (d.metadata?.source || d.name) === f.name && upstream(d.version) === f.version)) {
      out.duplicates.push(f);
      continue;
    }
    const e = entries.find((t) => (t.ids ?? [t.id]).includes(f.id) && t.package === f.name && (t.images ?? []).includes(image));
    if (!e) {
      out.blocking.push({ ...f, why: 'no triage entry' });
      continue;
    }
    const problem = triageProblem(e, today);
    if (problem) out.blocking.push({ ...f, why: problem });
    else out.triaged.push({ ...f, why: `${e.kind}: ${e.reason}` });
  }
  return out;
}

function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const { parse } = createRequire(join(root, 'apps', 'control-plane', 'package.json'))('yaml');
  const image = arg('--image');
  const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
  const triage = parse(readFileSync(arg('--triage') ?? join(root, 'docs', 'security', 'vuln-triage.yaml'), 'utf8'));
  const r = gate({ image, grype: read(arg('--grype')), sbom: read(arg('--sbom')), triage, today: new Date().toISOString().slice(0, 10) });
  const rows = [
    ...r.blocking.map((f) => ['BLOCKS', f]),
    ...r.triaged.map((f) => ['triaged', f]),
    ...r.duplicates.map((f) => ['debian-duplicate', { ...f, why: 'patched Debian package of the same upstream version' }]),
  ];
  const lines = [`### ${image}: ${r.blocking.length} blocking, ${r.triaged.length} triaged, ${r.duplicates.length} Debian duplicates, ${r.unfixed.length} with no distribution fix (reported)`, '',
    '| | Severity | Id | Package | Version | Type | Why |', '|---|---|---|---|---|---|---|',
    ...rows.map(([s, f]) => `| ${s} | ${f.severity} | ${f.id} | ${f.name} | ${f.version} | ${f.type} | ${f.why} |`), ''];
  console.log(lines.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  process.exitCode = r.blocking.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
