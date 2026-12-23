import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secretCheck } from '../../src/retention/secret-checks.service.js';

// M7b final review (IN-121): a restore must refuse secrets that are not the ones the backup was made with. The
// control plane records a check value per secret; restore.sh recomputes it from the files with
// infra/backup/secret-check.sh. The two implementations must agree.
const script = join(import.meta.dirname, '..', '..', '..', '..', 'infra', 'backup', 'secret-check.sh');

describe('secret check values', () => {
  it("restore.sh's secret check matches the control plane's", () => {
    const dir = mkdtempSync(join(tmpdir(), 'aether-sc-'));
    const pem = '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA==\n-----END PRIVATE KEY-----';
    for (const [name, value] of [['kek', 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE='], ['token_signing_key', pem]] as const) {
      writeFileSync(join(dir, name), `${value}\n`);
      const fromBash = execFileSync('bash', [script, name, join(dir, name)], { encoding: 'utf8' }).trim();
      expect(fromBash).toBe(secretCheck(name, value));
    }
  });

  it('differs per secret name and value', () => {
    expect(secretCheck('kek', 'a')).not.toBe(secretCheck('kek', 'b'));
    expect(secretCheck('kek', 'a')).not.toBe(secretCheck('evidence_signing_key', 'a'));
    expect(secretCheck('kek', 'a')).toMatch(/^[0-9a-f]{64}$/);
  });
});
