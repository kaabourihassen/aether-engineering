import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Links from a document to the tests that prove it (the threat-control matrix, M7 AC 1; the resilience suite, M7 AC 3):
 * the test must exist under its name and run in the CI job the link names.
 */
export type Job = 'node' | 'python' | 'integration' | 'executor-docker' | 'e2e-smoke';
export interface TestLink { file: string; name: string; job: Job }

/** The CI job that runs a test file (ci.yml): by path, and for Python by the docker marker. */
export function jobOf(file: string, name: string, text: string): Job | null {
  if (file.startsWith('apps/dashboard/e2e/')) return 'e2e-smoke';
  if (file.startsWith('apps/control-plane/test/integration/')) return 'integration';
  if (/^(apps\/[^/]+\/test\/|apps\/[^/]+\/src\/.*\.test\.tsx?$|packages\/contracts\/test\/)/.test(file)) return 'node';
  if (/^services\/[^/]+\/tests\//.test(file)) {
    if (/^pytestmark = pytest\.mark\.docker\b/m.test(text)) return 'executor-docker';
    const at = text.indexOf(name);
    const before = at >= 0 ? text.slice(Math.max(0, text.lastIndexOf('\ndef ', at) - 200), at) : '';
    return /@pytest\.mark\.docker\b/.test(before) ? 'executor-docker' : 'python';
  }
  return null;
}

/** Problems with one link, prefixed by `where`; none when the test exists under its name in the named job. */
export function checkLink(l: TestLink, repoRoot: string, where: string): string[] {
  const path = join(repoRoot, l.file);
  if (!existsSync(path)) return [`${where}: ${l.file} does not exist`];
  const text = readFileSync(path, 'utf8');
  const problems: string[] = [];
  if (!text.includes(l.name)) problems.push(`${where}: ${l.name} not found in ${l.file}`);
  const job = jobOf(l.file, l.name, text);
  if (job !== l.job) problems.push(`${where}: ${l.file} runs in ${job ?? 'no CI job'}, not ${l.job}`);
  return problems;
}
