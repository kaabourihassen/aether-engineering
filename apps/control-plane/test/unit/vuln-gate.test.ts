import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
// @ts-expect-error -- a plain .mjs script, no type declarations
import { gate, SCANNED_IMAGES } from '../../../../scripts/vuln-gate.mjs';

/** M7e (M7 AC 6): the release has no unresolved HIGH/CRITICAL; the gate decides what "resolved" means, nothing else. */
const root = join(import.meta.dirname, '..', '..', '..', '..');
const today = '2026-12-23';

type Art = { name: string; version: string; type: string; path?: string };
const match = (sev: string, a: Art, id = 'CVE-2026-0001', fix = 'fixed') => ({
  vulnerability: { id, severity: sev, fix: { state: fix } },
  artifact: { name: a.name, version: a.version, type: a.type, locations: [{ path: a.path ?? '/x' }] },
});
const grype = (...matches: unknown[]) => ({ matches, descriptor: { name: 'grype' } });
const sbom = (...debs: { name: string; version: string; source?: string }[]) => ({
  artifacts: [
    { name: 'base-files', version: '12.4', type: 'deb', metadata: {} },
    ...debs.map((d) => ({ name: d.name, version: d.version, type: 'deb', metadata: { source: d.source ?? '' } })),
  ],
});
const krb5 = { name: 'krb5', version: '1.20.1', type: 'binary', path: '/usr/lib/x86_64-linux-gnu/libkrb5.so.3.3' };
const none = { entries: [] };

describe('vulnerability gate (M7e)', () => {
  it('blocks a HIGH or CRITICAL finding with no triage', () => {
    const r = gate({ image: 'executor', grype: grype(match('High', { name: 'tar', version: '7.5.22', type: 'npm' }), match('Critical', { name: 'curl', version: '8.22.0-r0', type: 'apk' })), sbom: sbom(), triage: none, today });
    expect(r.blocking.map((f: { name: string }) => f.name)).toEqual(['tar', 'curl']);
  });

  it('Medium and below never block', () => {
    const r = gate({ image: 'executor', grype: grype(...['Medium', 'Low', 'Negligible', 'Unknown'].map((s) => match(s, { name: 'x', version: '1', type: 'npm' }))), sbom: sbom(), triage: none, today });
    expect(r.blocking).toEqual([]);
  });

  it('counts a binary-classifier match as a duplicate only when dpkg has the same upstream version', () => {
    const patched = sbom({ name: 'libkrb5-3', version: '1.20.1-2+deb12u5', source: 'krb5' }, { name: 'openssl', version: '3.0.22-1~deb12u2' }, { name: 'util-linux', version: '1:2.38.1-5+deb12u4' });
    const r = gate({
      image: 'agent-runtime',
      grype: grype(match('Critical', krb5), match('High', { name: 'openssl', version: '3.0.22', type: 'binary', path: '/usr/bin/openssl' }), match('High', { name: 'util-linux', version: '2.38.1', type: 'binary', path: '/usr/bin/getopt' })),
      sbom: patched,
      triage: none,
      today,
    });
    expect(r.blocking).toEqual([]);
    expect(r.duplicates).toHaveLength(3);
    // Another upstream version is not the same code: it blocks.
    const other = gate({ image: 'agent-runtime', grype: grype(match('Critical', { ...krb5, version: '1.19.2' })), sbom: patched, triage: none, today });
    expect(other.blocking).toHaveLength(1);
  });

  it('a vendored binary outside dpkg still blocks', () => {
    const r = gate({ image: 'agent-runtime', grype: grype(match('Critical', krb5)), sbom: sbom({ name: 'libc6', version: '2.36-9+deb12u10', source: 'glibc' }), triage: none, today });
    expect(r.blocking).toHaveLength(1);
    // A non-binary match never counts as a duplicate, even with a same-named deb.
    const npm = gate({ image: 'agent-runtime', grype: grype(match('High', { name: 'openssl', version: '3.0.22', type: 'npm' })), sbom: sbom({ name: 'openssl', version: '3.0.22-1~deb12u2' }), triage: none, today });
    expect(npm.blocking).toHaveLength(1);
  });

  it('an OS-package finding the distribution has not fixed is reported, not blocking', () => {
    const r = gate({
      image: 'agent-runtime',
      grype: grype(match('Critical', { name: 'libc6', version: '2.36-9+deb12u10', type: 'deb' }, 'CVE-2026-0002', 'wont-fix'), match('High', { name: 'curl', version: '8.22.0-r0', type: 'apk' }, 'CVE-2026-0003', 'not-fixed')),
      sbom: sbom(),
      triage: none,
      today,
    });
    expect(r.blocking).toEqual([]);
    expect(r.unfixed).toHaveLength(2);
    // Once the distribution ships a fix, the same finding blocks until the image picks it up.
    const fixed = gate({ image: 'agent-runtime', grype: grype(match('Critical', { name: 'libc6', version: '2.36-9+deb12u10', type: 'deb' }, 'CVE-2026-0002', 'fixed')), sbom: sbom(), triage: none, today });
    expect(fixed.blocking).toHaveLength(1);
  });

  it('a finding with no fix outside OS packages still blocks', () => {
    for (const type of ['npm', 'python', 'go-module', 'rust-crate', 'binary']) {
      const r = gate({ image: 'agent-runtime', grype: grype(match('High', { name: 'pkg', version: '1.0.0', type }, 'GHSA-xxxx', 'not-fixed')), sbom: sbom(), triage: none, today });
      expect(r.blocking, type).toHaveLength(1);
    }
  });

  const entry = (over: object) => ({ id: 'GHSA-aaaa-bbbb-cccc', images: ['sandbox-node'], package: 'tar', kind: 'not-affected', reason: 'The vulnerable code path is never executed in this image by any platform command.', expires: '2027-03-20', ...over });
  const tarHigh = grype(match('High', { name: 'tar', version: '7.5.22', type: 'npm' }, 'GHSA-aaaa-bbbb-cccc'));

  it('a triage entry resolves its finding only for the images it names', () => {
    const triage = { entries: [entry({})] };
    expect(gate({ image: 'sandbox-node', grype: tarHigh, sbom: sbom(), triage, today }).triaged).toHaveLength(1);
    expect(gate({ image: 'sandbox-node', grype: tarHigh, sbom: sbom(), triage, today }).blocking).toEqual([]);
    expect(gate({ image: 'control-plane', grype: tarHigh, sbom: sbom(), triage, today }).blocking).toHaveLength(1);
  });

  it('an entry may list several advisories of one package', () => {
    const two = grype(match('High', { name: 'tar', version: '7.5.22', type: 'npm' }, 'GHSA-aaaa-bbbb-cccc'), match('High', { name: 'tar', version: '7.5.22', type: 'npm' }, 'GHSA-dddd-eeee-ffff'));
    const { id: _id, ...rest } = entry({});
    const r = gate({ image: 'sandbox-node', grype: two, sbom: sbom(), triage: { entries: [{ ...rest, ids: ['GHSA-aaaa-bbbb-cccc', 'GHSA-dddd-eeee-ffff'] }] }, today });
    expect(r.blocking).toEqual([]);
    expect(r.triaged).toHaveLength(2);
    // Another package with the same advisory id is not covered.
    const other = gate({ image: 'sandbox-node', grype: grype(match('High', { name: 'minizlib', version: '1', type: 'npm' }, 'GHSA-aaaa-bbbb-cccc')), sbom: sbom(), triage: { entries: [{ ...rest, ids: ['GHSA-aaaa-bbbb-cccc'] }] }, today });
    expect(other.blocking).toHaveLength(1);
  });

  it('a vendored copy in a non-system path is never a Debian duplicate, even at the same version', () => {
    const patched = sbom({ name: 'libkrb5-3', version: '1.20.1-2+deb12u5', source: 'krb5' });
    for (const path of ['/opt/vendor/lib/libkrb5.so.3', '/usr/local/lib/libkrb5.so.3', '/venv/lib/python3.12/site-packages/x/libkrb5.so.3', '/app/node_modules/x/libkrb5.so.3']) {
      const r = gate({ image: 'agent-runtime', grype: grype(match('Critical', { ...krb5, path })), sbom: patched, triage: none, today });
      expect(r.blocking, path).toHaveLength(1);
    }
  });

  it('a triage entry expiring more than 92 days ahead blocks', () => {
    const r = gate({ image: 'sandbox-node', grype: tarHigh, sbom: sbom(), triage: { entries: [entry({ expires: '2027-03-31' })] }, today });
    expect(r.blocking).toHaveLength(1);
    expect(r.blocking[0].why).toMatch(/92 days/);
    expect(gate({ image: 'sandbox-node', grype: tarHigh, sbom: sbom(), triage: { entries: [entry({ expires: '2027-03-25' })] }, today }).blocking).toEqual([]);
  });

  it('an expired triage entry blocks', () => {
    const r = gate({ image: 'sandbox-node', grype: tarHigh, sbom: sbom(), triage: { entries: [entry({ expires: '2026-12-22' })] }, today });
    expect(r.blocking).toHaveLength(1);
    expect(r.blocking[0].why).toMatch(/expired/);
  });

  it('an accepted risk needs a PO signoff', () => {
    for (const signoff of [undefined, 'pending']) {
      const r = gate({ image: 'sandbox-node', grype: tarHigh, sbom: sbom(), triage: { entries: [entry({ kind: 'accepted-risk', signoff })] }, today });
      expect(r.blocking, String(signoff)).toHaveLength(1);
      expect(r.blocking[0].why).toMatch(/sign/);
    }
    const signed = gate({ image: 'sandbox-node', grype: tarHigh, sbom: sbom(), triage: { entries: [entry({ kind: 'accepted-risk', signoff: 'Some One, 2026-12-23' })] }, today });
    expect(signed.blocking).toEqual([]);
  });

  it('a not-affected entry needs a real reason', () => {
    const r = gate({ image: 'sandbox-node', grype: tarHigh, sbom: sbom(), triage: { entries: [entry({ reason: 'n/a' })] }, today });
    expect(r.blocking).toHaveLength(1);
  });

  it('an empty or missing scan blocks', () => {
    expect(() => gate({ image: 'executor', grype: {}, sbom: sbom(), triage: none, today })).toThrow(/grype/);
    expect(() => gate({ image: 'executor', grype: grype(), sbom: { artifacts: [] }, triage: none, today })).toThrow(/SBOM/);
    expect(() => gate({ image: 'nope', grype: grype(), sbom: sbom(), triage: none, today })).toThrow(/image/);
  });

  it('every triage entry names an image the CI job scans', () => {
    const compose = readFileSync(join(root, 'infra', 'compose', 'docker-compose.yml'), 'utf8');
    const built = [...new Set([...compose.matchAll(/image:\s*aether\/([\w-]+):/g)].map((m) => m[1]))].sort();
    expect([...SCANNED_IMAGES].sort()).toEqual(built);
    const triage = parse(readFileSync(join(root, 'docs', 'security', 'vuln-triage.yaml'), 'utf8')) as { entries: { id?: string; ids?: string[]; images: string[] }[] };
    for (const e of triage.entries) for (const i of e.images) expect(SCANNED_IMAGES, `${e.id ?? (e.ids ?? []).join(',')}: ${i}`).toContain(i);
  });
});
