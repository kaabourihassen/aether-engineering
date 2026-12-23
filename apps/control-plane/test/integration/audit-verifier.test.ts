import { AuditChainVerifier } from '../../src/audit/chain-verifier.js';
import { AuditService } from '../../src/audit/audit.service.js';
import { type Infra, startApp, startInfra, type TestApp } from './harness.js';

let infra: Infra;
let t: TestApp;
beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

const verified = async () =>
  (await infra.ownerPool.query<{ data: { ok: boolean; checked: number; firstBrokenSeq?: number } }>(
    "SELECT data FROM audit.events WHERE action = 'audit.chain_verified' ORDER BY seq")).rows.map((r) => r.data);

// Doc 13 TH12 (IN-120): the hash chain is verified on a schedule (daily by default); each run is itself audited.
describe('nightly audit-chain verification', () => {
  it('a run verifies the chain and records audit.chain_verified', async () => {
    const audit = t.app.get(AuditService);
    for (let i = 0; i < 5; i++) await audit.record({ actor: { type: 'system', component: 'test' }, action: 'test.event', data: { i } });
    const result = await t.app.get(AuditChainVerifier).tick();
    expect(result).toMatchObject({ ok: true });
    expect(result!.checked).toBeGreaterThanOrEqual(5);
    expect(await verified()).toEqual([expect.objectContaining({ ok: true, checked: result!.checked })]);
  });

  it('a tampered row is reported as broken, logged, and the verifier keeps running', async () => {
    const client = await infra.ownerPool.connect();
    let seq: number;
    try {
      await client.query('ALTER TABLE audit.events DISABLE TRIGGER audit_events_append_only');
      const { rows } = await client.query<{ seq: number }>(
        `UPDATE audit.events SET data = '{"forged":true}' WHERE seq = (SELECT min(seq) + 2 FROM audit.events) RETURNING seq`);
      seq = Number(rows[0]!.seq);
      await client.query('ALTER TABLE audit.events ENABLE TRIGGER audit_events_append_only');
    } finally {
      client.release();
    }
    const verifier = t.app.get(AuditChainVerifier);
    const result = await verifier.tick();
    expect(result).toMatchObject({ ok: false, firstBrokenSeq: seq });
    expect(t.logs.text()).toContain('audit.chain_broken');
    expect((await verified()).at(-1)).toMatchObject({ ok: false, firstBrokenSeq: seq });
    // The next run still runs (and still finds the break).
    expect(await verifier.tick()).toMatchObject({ ok: false, firstBrokenSeq: seq });
  });
});
