import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

/**
 * M7 AC 5 (IN-123): every platform secret has a rotation runbook, rotate.sh can rotate it, and the CI drill
 * (`rotation-drill`, infra/rotate/drill.sh) executes that rotation. docs/security/rotation.yaml lists them.
 */
interface Rotation { name: string; phases: 'one' | 'two'; consumers: string[]; provider: boolean }

const root = join(import.meta.dirname, '..', '..', '..', '..');
const read = (...p: string[]) => readFileSync(join(root, ...p), 'utf8');
const manifestPath = join(root, 'docs', 'security', 'rotation.yaml');

/** The secrets init-secrets.mjs generates or creates (keys of its `generators` and `placeholders` objects). */
function initSecretNames(): string[] {
  const src = read('scripts', 'init-secrets.mjs');
  const block = (name: string) => {
    const start = src.indexOf(`const ${name} = {`);
    return src.slice(start, src.indexOf('\n};', start));
  };
  return [...`${block('generators')}\n${block('placeholders')}`.matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]!);
}

const manifest = () => (parse(readFileSync(manifestPath, 'utf8')) as { secrets: Rotation[] }).secrets;

describe('secret rotation coverage (M7 AC 5)', () => {
  it('every platform secret init-secrets creates is in the rotation manifest (the Langfuse overlay excepted)', () => {
    expect(existsSync(manifestPath)).toBe(true);
    const platform = initSecretNames().filter((n) => !n.startsWith('langfuse_'));
    expect(platform.length).toBeGreaterThanOrEqual(13);
    expect(manifest().map((s) => s.name).sort()).toEqual([...platform].sort());
  });

  it('each one has a runbook section, a case in rotate.sh and a step in the drill', () => {
    const runbook = read('docs', 'runbooks', 'secret-rotation.md');
    const rotate = read('infra', 'rotate', 'rotate.sh');
    const drill = read('infra', 'rotate', 'drill.sh');
    const missing = manifest().flatMap((s) => [
      ...(new RegExp(`^### \`${s.name}\`$`, 'm').test(runbook) ? [] : [`runbook: ### \`${s.name}\``]),
      ...(new RegExp(`^\\s+(?:[a-z_|]+\\|)?${s.name}(?:\\|[a-z_|]+)?\\)`, 'm').test(rotate) ? [] : [`rotate.sh: case ${s.name})`]),
      ...(new RegExp(`^\\s*step ${s.name}\\b`, 'm').test(drill) ? [] : [`drill.sh: step ${s.name}`]),
    ]);
    expect(missing).toEqual([]);
  });

  it('a two-phase secret has a previous-value secret mounted into the control plane; compose knows no other secret', () => {
    const compose = parse(read('infra', 'compose', 'docker-compose.yml')) as {
      secrets: Record<string, unknown>; services: Record<string, { secrets?: string[]; environment?: Record<string, string> }>;
    };
    const names = new Set(manifest().map((s) => s.name));
    const twoPhase = manifest().filter((s) => s.phases === 'two').map((s) => s.name);
    expect(twoPhase.sort()).toEqual(['evidence_signing_key', 'github_webhook_secret', 'kek', 'token_signing_key']);
    const cp = compose.services['control-plane']!;
    for (const n of twoPhase) {
      expect(cp.secrets).toContain(`${n}_previous`);
      expect(cp.environment?.[`${n.toUpperCase()}_PREVIOUS_FILE`]).toBe(`/run/secrets/${n}_previous`);
    }
    const unknown = Object.keys(compose.secrets).filter((k) => !names.has(k) && !(k.endsWith('_previous') && twoPhase.includes(k.slice(0, -'_previous'.length))));
    expect(unknown).toEqual([]);
  });

  it('the consumers named are the compose services that mount the secret', () => {
    const compose = parse(read('infra', 'compose', 'docker-compose.yml')) as { services: Record<string, { secrets?: string[] }> };
    const mounted = (name: string) => Object.entries(compose.services).filter(([, s]) => s.secrets?.includes(name)).map(([k]) => k).sort();
    expect(manifest().map((s) => [s.name, [...s.consumers].sort()])).toEqual(manifest().map((s) => [s.name, mounted(s.name)]));
  });

  it('CI runs the drill', () => {
    const ci = parse(read('.github', 'workflows', 'ci.yml')) as { jobs: Record<string, { steps: { run?: string }[] }> };
    expect(ci.jobs['rotation-drill']?.steps.some((s) => s.run?.includes('infra/rotate/drill.sh'))).toBe(true);
  });
});
