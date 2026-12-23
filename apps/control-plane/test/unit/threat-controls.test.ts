import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

/**
 * M7 AC 1 (IN-120): docs/security/threat-controls.yaml links every doc 13 §2 control to the tests that prove it.
 * This keeps the links honest: every threat is present, every linked test exists under its name, and it runs in the
 * CI job the matrix names (a docker-marked executor test runs only in executor-docker).
 */
type Job = 'node' | 'python' | 'integration' | 'executor-docker' | 'e2e-smoke';
interface TestLink { file: string; name: string; job: Job }
interface Control {
  control: string;
  status: 'tested' | 'accepted-risk' | 'planned';
  tests?: TestLink[];
  risk?: { rationale?: string; signoff?: string };
  plan?: string;
}
interface Matrix { threats: { id: string; title: string; controls: Control[] }[] }

const root = join(import.meta.dirname, '..', '..', '..', '..');
const load = () => parse(readFileSync(join(root, 'docs', 'security', 'threat-controls.yaml'), 'utf8')) as Matrix;

function idsFromDoc13(): string[] {
  const doc = readFileSync(join(root, 'docs', 'blueprint', '13-security-model.md'), 'utf8');
  const section = doc.slice(doc.indexOf('## 2.'), doc.indexOf('## 3.'));
  return [...section.matchAll(/^\| (TH\d+) \|/gm)].map((m) => m[1]!);
}

/** The CI job that runs a test file (ci.yml): by path, and for Python by the docker marker. */
function jobOf(file: string, name: string, text: string): Job | null {
  if (file.startsWith('apps/dashboard/e2e/')) return 'e2e-smoke';
  if (file.startsWith('apps/control-plane/test/integration/')) return 'integration';
  if (/^(apps\/[^/]+\/test\/|packages\/contracts\/test\/)/.test(file)) return 'node';
  if (/^services\/[^/]+\/tests\//.test(file)) {
    if (/^pytestmark = pytest\.mark\.docker\b/m.test(text)) return 'executor-docker';
    const at = text.indexOf(name);
    const before = at >= 0 ? text.slice(Math.max(0, text.lastIndexOf('\ndef ', at) - 200), at) : '';
    return /@pytest\.mark\.docker\b/.test(before) ? 'executor-docker' : 'python';
  }
  return null;
}

export function checkMatrix(m: Matrix, repoRoot: string, docIds: string[]): string[] {
  const problems: string[] = [];
  const ids = m.threats.map((t) => t.id);
  for (const id of docIds) if (!ids.includes(id)) problems.push(`${id} is in doc 13 §2 but not in the matrix`);
  for (const id of ids) if (!docIds.includes(id)) problems.push(`${id} is in the matrix but not in doc 13 §2`);
  for (const t of m.threats) {
    if (t.controls.length === 0) problems.push(`${t.id} has no controls`);
    for (const c of t.controls) {
      const where = `${t.id} "${c.control}"`;
      if (c.status === 'tested') {
        if (!c.tests?.length) problems.push(`${where}: tested without tests`);
        for (const l of c.tests ?? []) {
          const path = join(repoRoot, l.file);
          if (!existsSync(path)) {
            problems.push(`${where}: ${l.file} does not exist`);
            continue;
          }
          const text = readFileSync(path, 'utf8');
          if (!text.includes(l.name)) problems.push(`${where}: ${l.name} not found in ${l.file}`);
          const job = jobOf(l.file, l.name, text);
          if (job !== l.job) problems.push(`${where}: ${l.file} runs in ${job ?? 'no CI job'}, not ${l.job}`);
        }
      } else if (c.status === 'accepted-risk') {
        if (!c.risk?.rationale?.trim()) problems.push(`${where}: accepted risk without a rationale`);
        if (!c.risk?.signoff || !(c.risk.signoff === 'pending' || /^.+, \d{4}-\d{2}-\d{2}$/.test(c.risk.signoff))) {
          problems.push(`${where}: signoff must be "pending" or "<name>, <YYYY-MM-DD>"`);
        }
      } else if (c.status === 'planned') {
        if (!/^M\d+[a-z]?$/.test(c.plan ?? '')) problems.push(`${where}: planned without a sub-plan (e.g. M7d)`);
      } else {
        problems.push(`${where}: unknown status ${String(c.status)}`);
      }
    }
  }
  return problems;
}

describe('threat-control matrix (M7 AC 1)', () => {
  it('every doc 13 §2 threat is in the matrix and every link holds', () => {
    expect(idsFromDoc13()).toHaveLength(13);
    expect(checkMatrix(load(), root, idsFromDoc13())).toEqual([]);
  });

  const one = (c: Control): Matrix => ({ threats: [{ id: 'TH1', title: 't', controls: [c] }] });

  it('fails when a linked test does not exist', () => {
    const m = one({ control: 'c', status: 'tested', tests: [{ file: 'services/executor/tests/test_auth.py', name: 'test_nope', job: 'python' }] });
    expect(checkMatrix(m, root, ['TH1'])).toEqual([expect.stringMatching(/^TH1 .* test_nope not found/)]);
  });

  it('fails when a docker test is linked to the python job', () => {
    const m = one({ control: 'c', status: 'tested', tests: [{ file: 'services/executor/tests/test_docker_live.py', name: 'test_test_phase_has_no_network', job: 'python' }] });
    expect(checkMatrix(m, root, ['TH1'])).toEqual([expect.stringMatching(/runs in executor-docker, not python/)]);
  });

  it('fails on a missing threat and on a risk without a sign-off field', () => {
    const m = one({ control: 'c', status: 'accepted-risk', risk: { rationale: 'r' } });
    expect(checkMatrix(m, root, ['TH1', 'TH2'])).toEqual([expect.stringMatching(/TH2 is in doc 13/), expect.stringMatching(/signoff must be/)]);
  });

  it('lists the accepted risks awaiting the PO and the planned controls', () => {
    const open = load().threats.flatMap((t) => t.controls.filter((c) => c.status !== 'tested' && c.risk?.signoff !== undefined && c.risk.signoff === 'pending').map((c) => `${t.id}: ${c.control}`));
    const planned = load().threats.flatMap((t) => t.controls.filter((c) => c.status === 'planned').map((c) => `${t.id}: ${c.control} (${c.plan})`));
    // The PO signs these (docs/security/threat-controls.yaml); M7 AC 1 is ticked once none is pending and none is planned.
    // eslint-disable-next-line no-console -- the open items, printed for the PO in the test output
    console.info(`accepted risks awaiting sign-off:\n  ${open.join('\n  ')}\nplanned:\n  ${planned.join('\n  ')}`);
  });
});
