import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

/**
 * M7d final review: rotate.sh must never drop the old value of a two-phase secret, nor start a rotation, unless the
 * control plane can be seen running (with a stub `docker` standing in for the stack).
 */
const root = join(import.meta.dirname, '..', '..', '..', '..');
const rotate = join(root, 'infra', 'rotate', 'rotate.sh');

function setup(dockerScript: string) {
  const dir = mkdtempSync(join(tmpdir(), 'rotate-'));
  const secrets = join(dir, 'secrets');
  const bin = join(dir, 'bin');
  spawnSync('mkdir', ['-p', secrets, bin]);
  writeFileSync(join(secrets, 'kek'), 'TkVXLWtleS1uZXctbmV3LW5ldy1uZXctbmV3LW5ldy0=\n');
  writeFileSync(join(secrets, 'kek_previous'), 'T0xELWtleS1vbGQtb2xkLW9sZC1vbGQtb2xkLW9sZC0=\n');
  writeFileSync(join(bin, 'docker'), `#!/usr/bin/env bash\n${dockerScript}\n`);
  chmodSync(join(bin, 'docker'), 0o755);
  const run = (...args: string[]) => spawnSync('bash', [rotate, ...args], {
    encoding: 'utf8',
    env: { ...process.env, AETHER_SECRETS_DIR: secrets, PATH: `${bin}${delimiter}${process.env.PATH}` },
  });
  return { secrets, run };
}

describe('rotate.sh guards (M7d final review)', () => {
  it('finish refuses, keeping the previous KEK, when the control plane is not running', () => {
    const { secrets, run } = setup('exit 0'); // `docker compose ps` lists nothing
    const r = run('kek', 'finish');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/control plane/);
    expect(readFileSync(join(secrets, 'kek_previous'), 'utf8')).toContain('T0xE');
  });

  it('finish refuses, keeping the previous KEK, when docker compose fails', () => {
    const { secrets, run } = setup('echo "cannot connect to the Docker daemon" >&2; exit 1');
    const r = run('kek', 'finish');
    expect(r.status).not.toBe(0);
    expect(readFileSync(join(secrets, 'kek_previous'), 'utf8')).toContain('T0xE');
  });

  it('begin refuses before writing anything when the control plane is not running', () => {
    const { secrets, run } = setup('exit 0');
    writeFileSync(join(secrets, 'kek_previous'), '');
    const r = run('kek', 'begin');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/control plane/);
    expect(readFileSync(join(secrets, 'kek'), 'utf8')).toContain('TkVX');
    expect(readFileSync(join(secrets, 'kek_previous'), 'utf8')).toBe('');
  });
});
