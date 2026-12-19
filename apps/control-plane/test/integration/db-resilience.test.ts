import { createOwner, type Infra, startApp, startInfra, type TestApp } from './harness.js';

let infra: Infra;
let t: TestApp;

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

describe('database connection loss', () => {
  // A Postgres restart (or failover) terminates idle pool connections with 57P01. pg emits that as an 'error' event on
  // the Pool; without a listener it is an uncaught exception that kills the control plane (CI run 50495113904).
  it('survives the server terminating idle connections and keeps serving', async () => {
    await Promise.all(Array.from({ length: 5 }, () => t.http.get('/api/v1/health'))); // warm several pool clients
    const { rows } = await infra.ownerPool.query(
      `SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity
       WHERE application_name = 'aether-control-plane' AND pid <> pg_backend_pid()`,
    );
    expect(rows[0].n).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 300)); // let the idle clients receive the termination
    const res = await t.http.get('/api/v1/health');
    expect(res.status).toBe(200);
    expect(t.logs.text()).toContain('idle database connection error');
  });
});
