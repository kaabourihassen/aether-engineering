#!/usr/bin/env node
// M7e: a release tag vX.Y.Z must match every package's version and have its notes in docs/releases/vX.Y.Z.md.
//   node scripts/release-check.mjs v1.0.0
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MANIFESTS = [
  'apps/control-plane/package.json', 'apps/dashboard/package.json', 'packages/contracts/package.json',
  'pyproject.toml', 'services/agent-runtime/pyproject.toml', 'services/egress-proxy/pyproject.toml', 'services/executor/pyproject.toml',
  // The versions the workers report in their heartbeats.
  'services/agent-runtime/src/aether_runtime/__init__.py', 'services/executor/src/aether_executor/main.py',
];

export function check(tag, root = join(dirname(fileURLToPath(import.meta.url)), '..')) {
  const m = /^v(\d+\.\d+\.\d+)$/.exec(tag ?? '');
  if (!m) return [`tag ${tag} is not vX.Y.Z`];
  const version = m[1];
  const problems = [];
  for (const f of MANIFESTS) {
    const text = readFileSync(join(root, f), 'utf8');
    const found = f.endsWith('.json') ? JSON.parse(text).version
      : f.endsWith('.py') ? /^__version__ = "([^"]+)"/m.exec(text)?.[1]
        : /^version\s*=\s*"([^"]+)"/m.exec(text)?.[1];
    if (found !== version) problems.push(`${f}: version ${found}, tag says ${version}`);
  }
  const notes = join(root, 'docs', 'releases', `${tag}.md`);
  if (!existsSync(notes) || readFileSync(notes, 'utf8').trim().length < 200) problems.push(`docs/releases/${tag}.md is missing or empty`);
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const problems = check(process.argv[2]);
  for (const p of problems) console.error(p);
  process.exitCode = problems.length ? 1 : 0;
}
