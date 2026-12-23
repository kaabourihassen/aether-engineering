import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

/** M7b (M7 AC 2, IN-121): the backup service's shape; the restore itself is the CI drill (restore-drill-*). */
const root = join(import.meta.dirname, '..', '..', '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
type Service = { healthcheck?: { test?: string[] }; image?: string; entrypoint?: string[]; environment?: Record<string, string>; secrets?: string[]; volumes?: string[]; ports?: unknown[] };

describe('backup and restore (M7 AC 2)', () => {
  it('the backup service runs every 15 minutes, reads the data volume read-only and never mounts secrets beyond the DB owner password', () => {
    const svc = (parse(read('infra/compose/docker-compose.yml')) as { services: Record<string, Service> }).services.backup;
    expect(svc).toBeDefined();
    expect(svc!.environment?.BACKUP_INTERVAL_SECONDS).toBe('${BACKUP_INTERVAL_SECONDS:-900}');
    expect(svc!.secrets).toEqual(['db_owner_password']);
    expect(svc!.volumes).toContain('aether-data:/var/lib/aether:ro');
    expect(svc!.volumes).toContain('../backup:/opt/aether-backup:ro');
    expect(svc!.ports ?? []).toEqual([]);
    // A stopped or failing backup shows as unhealthy (M7b final review).
    expect(svc!.healthcheck?.test).toEqual(['CMD', 'bash', '/opt/aether-backup/healthcheck.sh']);
    const script = read('infra/backup/backup.sh');
    expect(script).toContain('--lock-wait-timeout=60s'); // a held lock fails a backup instead of hanging the loop
    expect(script).toContain('bash "$0" --once'); // each backup its own process: errexit applies
    expect(script).toContain('umask 077'); // backups are private
    // The script itself refuses a longer interval unless the RPO is consciously given up.
    expect(read('infra/backup/backup.sh')).toMatch(/INTERVAL > 900 \)\) && \[\[ "\$\{BACKUP_ALLOW_RPO_ABOVE_15M:-0\}" != 1 \]\]/);
  });

  it('restore.sh checks the secrets (present and matching) and the checksums before it touches the database', () => {
    const lines = read('infra/backup/restore.sh').split('\n');
    const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
    const secrets = at(/missing secret/);
    const sums = at(/sha256sum -c/);
    const matching = at(/is not the one this backup was made with/);
    const firstDb = at(/up -d --wait postgres/);
    expect(secrets).toBeGreaterThan(0);
    expect(sums).toBeGreaterThan(secrets);
    expect(matching).toBeGreaterThan(sums);
    expect(firstDb).toBeGreaterThan(matching);
    expect(at(/pg_restore/)).toBeGreaterThan(at(/the database is not empty/));
  });

  it('the restore drill runs in CI on a second, fresh runner', () => {
    const jobs = (parse(read('.github/workflows/ci.yml')) as { jobs: Record<string, { needs?: string[] | string; steps: { run?: string }[] }> }).jobs;
    expect(jobs['restore-drill-backup']?.steps.some((s) => s.run?.includes('drill.sh backup'))).toBe(true);
    const restore = jobs['restore-drill-restore'];
    expect([restore?.needs].flat()).toContain('restore-drill-backup');
    expect(restore?.steps.some((s) => s.run?.includes('drill.sh restore'))).toBe(true);
  });
});
