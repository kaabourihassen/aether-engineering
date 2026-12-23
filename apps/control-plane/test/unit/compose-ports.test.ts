import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

/** Doc 13 TH9 (IN-120): the platform is local-first; no compose file publishes a port beyond the loopback interface. */
const dir = join(import.meta.dirname, '..', '..', '..', '..', 'infra', 'compose');
type Port = string | number | { host_ip?: string; published?: string | number; target?: number };

/** The host IP of one `ports` entry: short syntax `[ip:]host:container[/proto]` or the long form's `host_ip`. */
export function hostIp(p: Port): string | null {
  if (typeof p === 'object') return p.host_ip ?? null;
  const s = String(p).replace(/\/(tcp|udp)$/, '');
  // Expand ${VAR:-default} first: its colon is not a separator.
  const parts = s.replace(/\$\{[^}]*\}/g, 'X').split(':');
  return parts.length === 3 ? parts[0]! : null;
}

describe('published ports (doc 13 TH9: localhost binding)', () => {
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));

  it('parses short and long port syntax', () => {
    expect(hostIp('127.0.0.1:${AETHER_HTTP_PORT:-3000}:3000')).toBe('127.0.0.1');
    expect(hostIp('3000:3000')).toBeNull();
    expect(hostIp('8080')).toBeNull();
    expect(hostIp({ host_ip: '0.0.0.0', published: 80, target: 80 })).toBe('0.0.0.0');
  });

  it('every published port binds 127.0.0.1', () => {
    expect(files.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    let seen = 0;
    for (const f of files) {
      const doc = parse(readFileSync(join(dir, f), 'utf8')) as { services?: Record<string, { ports?: Port[] }> } | null;
      for (const [name, svc] of Object.entries(doc?.services ?? {})) {
        for (const p of svc.ports ?? []) {
          seen++;
          if (hostIp(p) !== '127.0.0.1') offenders.push(`${f} ${name}: ${JSON.stringify(p)}`);
        }
      }
    }
    expect(seen).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });

  // The Docker-facing services: no host port, no host networking (pentest-2026-12: no live probe can see them in CI).
  it('the executor, egress proxy and Docker socket proxy publish no port and none uses host networking', () => {
    const found: string[] = [];
    for (const f of files) {
      const doc = parse(readFileSync(join(dir, f), 'utf8')) as { services?: Record<string, { ports?: Port[]; network_mode?: string }> } | null;
      for (const [name, svc] of Object.entries(doc?.services ?? {})) {
        if (svc.network_mode === 'host') found.push(`${f} ${name}: network_mode host`);
        if (['executor', 'egress-proxy', 'docker-socket-proxy'].includes(name) && svc.ports?.length) found.push(`${f} ${name}: ports ${JSON.stringify(svc.ports)}`);
      }
    }
    expect(found).toEqual([]);
  });
});
