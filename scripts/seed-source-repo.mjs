#!/usr/bin/env node
/**
 * Seed a local directory into the executor's data volume as a bare source repository (IN-44):
 *
 *   node scripts/seed-source-repo.mjs <directory> <name> [--project <compose project>]
 *
 * The result is /var/lib/aether/sources/<name>.git, registered on a project with
 * cloneUrl "file:///var/lib/aether/sources/<name>.git". The directory's files become one commit on `main`; any existing
 * source of that name is replaced. Runs inside a one-off executor container (it has git and owns the volume), with the
 * directory mounted read-only.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { project: { type: 'string' } } });
const [dir, name] = positionals;
if (!dir || !name) {
  console.error('Usage: node scripts/seed-source-repo.mjs <directory> <name> [--project <compose project>]');
  process.exit(2);
}
if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) || name.includes('..')) {
  console.error(`invalid source name "${name}": lowercase letters, digits, ".", "_" and "-" only`);
  process.exit(2);
}
const source = resolve(dir);
if (!existsSync(source) || !statSync(source).isDirectory()) {
  console.error(`not a directory: ${source}`);
  process.exit(2);
}

const script = `set -eu
work=$(mktemp -d)
cp -R /seed/. "$work/"
rm -rf "$work/.git" "$work/node_modules"
cd "$work"
# A Windows bind mount reports every file as 0777: commit files as 0644, and 0755 only when they start with "#!".
find . -type f -exec chmod 0644 {} +
find . -type f -exec sh -c 'for f; do [ "$(head -c 2 "$f")" = "#!" ] && chmod 0755 "$f"; done; true' sh {} +
git init -q -b main
git add -A
git -c user.name="Aether Seed" -c user.email=seed@aether.local commit -q -m "Seed ${name}"
mkdir -p /var/lib/aether/sources
rm -rf "/var/lib/aether/sources/${name}.git"
git clone -q --bare "$work" "/var/lib/aether/sources/${name}.git"
rm -rf "$work"
echo "seeded file:///var/lib/aether/sources/${name}.git at $(git -C /var/lib/aether/sources/${name}.git rev-parse main)"
`;

const compose = ['compose', '-f', 'infra/compose/docker-compose.yml', ...(values.project ? ['-p', values.project] : [])];
execFileSync(
  'docker',
  [...compose, 'run', '--rm', '--no-deps', '-T', '-v', `${source}:/seed:ro`, '--entrypoint', 'sh', 'executor', '-c', script],
  { stdio: 'inherit' },
);
