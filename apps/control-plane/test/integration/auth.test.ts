import { open } from '../../src/auth/crypto-box.js';
import { totp } from '../../src/auth/totp.js';
import { bearer, createOwner, type Infra, login, OWNER, startApp, startInfra, type TestApp } from './harness.js';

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

describe('authentication (M1 AC: PO login with password + TOTP; CSRF enforced)', () => {
  it('rejects bad credentials with a uniform error', async () => {
    const wrongPw = await t.http.post('/api/v1/auth/login').send({ email: OWNER.email, password: 'wrong password!!' });
    const noUser = await t.http.post('/api/v1/auth/login').send({ email: 'nobody@aether.test', password: 'wrong password!!' });
    expect(wrongPw.status).toBe(401);
    expect(noUser.status).toBe(401);
    expect(wrongPw.body.detail).toBe(noUser.body.detail);
    expect(wrongPw.headers['content-type']).toContain('application/problem+json');
  });

  it('issues an HttpOnly, SameSite=Strict session cookie and a CSRF token', async () => {
    const res = await t.http.post('/api/v1/auth/login').send({ email: OWNER.email, password: OWNER.password });
    expect(res.status).toBe(200);
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/aether_session=/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(res.body.csrfToken).toEqual(expect.any(String));
    expect(res.body.user).toMatchObject({ email: OWNER.email, role: 'owner', mfaEnabled: false });
  });

  it('a session without a CSRF token cannot mutate state', async () => {
    const { agent, csrf } = await login(t);
    const body = { agentKey: 'echo', purpose: 'csrf-check', input: {} };
    const noCsrf = await agent.post('/api/v1/runs').set('Idempotency-Key', 'csrf-1').send(body);
    expect(noCsrf.status).toBe(403);
    const wrongCsrf = await agent.post('/api/v1/runs').set('Idempotency-Key', 'csrf-2').set('x-csrf-token', 'forged').send(body);
    expect(wrongCsrf.status).toBe(403);
    const ok = await agent.post('/api/v1/runs').set('Idempotency-Key', 'csrf-3').set('x-csrf-token', csrf).send(body);
    expect(ok.status).toBe(201);
    // Reads need no CSRF token.
    expect((await agent.get('/api/v1/auth/me')).status).toBe(200);
  });

  it('enrols TOTP, then requires it at login', async () => {
    const { agent, csrf } = await login(t);
    const enroll = await agent.post('/api/v1/auth/totp/enroll').set('x-csrf-token', csrf);
    expect(enroll.status).toBe(200);
    expect(enroll.body.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    const secret = enroll.body.secret as string;

    // IN-138: a wrong code is MFA_REQUIRED, not UNAUTHENTICATED: the session is fine, so the dashboard must not log out.
    const wrong = await agent.post('/api/v1/auth/totp/verify').set('x-csrf-token', csrf).send({ code: totp(secret) === '000000' ? '111111' : '000000' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe('MFA_REQUIRED');
    expect((await agent.post('/api/v1/auth/totp/verify').set('x-csrf-token', csrf).send({ code: totp(secret) })).status).toBe(204);

    const withoutCode = await t.http.post('/api/v1/auth/login').send({ email: OWNER.email, password: OWNER.password });
    expect(withoutCode.status).toBe(401);
    expect(withoutCode.body.code).toBe('MFA_REQUIRED');
    const wrongCode = await t.http.post('/api/v1/auth/login').send({ email: OWNER.email, password: OWNER.password, totpCode: '123456' });
    expect(wrongCode.status).toBe(401);

    const { agent: mfaAgent } = await login(t, totp(secret));
    const me = await mfaAgent.get('/api/v1/auth/me');
    expect(me.body).toMatchObject({ user: { mfaEnabled: true }, mfaVerified: true });
  });

  it('logout revokes the session server-side', async () => {
    const { agent, csrf } = await login(t, totp(await currentSecretFromAudit()));
    expect((await agent.post('/api/v1/auth/logout').set('x-csrf-token', csrf)).status).toBe(204);
    expect((await agent.get('/api/v1/auth/me')).status).toBe(401);
  });

  it('is default-deny: every non-public route requires the right credential type', async () => {
    expect((await t.http.get('/api/v1/runs')).status).toBe(401);
    expect((await t.http.get('/api/v1/audit-events')).status).toBe(401);
    expect((await t.http.post('/internal/v1/runs/0193f2c1-7b2a-7cc0-8f00-000000000001/claim').send({})).status).toBe(401);
    // The executor's token is not accepted where the runtime's is required.
    const wrongService = await t.http
      .post('/internal/v1/runs/0193f2c1-7b2a-7cc0-8f00-000000000001/claim')
      .set(bearer(t.config.serviceTokens.executor))
      .send({ workerId: 'w', runtimeVersion: '0' });
    expect(wrongService.status).toBe(401);
    // A service token is not a capability token.
    const svcAsCap = await t.http
      .post('/internal/v1/runs/0193f2c1-7b2a-7cc0-8f00-000000000001/heartbeat')
      .set(bearer(t.config.serviceTokens.agentRuntime))
      .send({});
    expect(svcAsCap.status).toBe(401);
    // Public endpoints.
    expect((await t.http.get('/api/v1/health')).status).toBe(200);
    expect((await t.http.get('/internal/v1/.well-known/jwks.json')).status).toBe(200);
  });

  it('a service may only register workers of its own kind', async () => {
    const hb = { workerId: 'x', kind: 'executor', version: '0', capacity: 1, inFlight: 0 };
    expect((await t.http.post('/internal/v1/workers/heartbeat').set(bearer(t.config.serviceTokens.agentRuntime)).send(hb)).status).toBe(403);
    expect((await t.http.post('/internal/v1/workers/heartbeat').set(bearer(t.config.serviceTokens.executor)).send(hb)).status).toBe(204);
  });

  it('records logins and failures in the audit log', async () => {
    const { rows } = await infra.ownerPool.query(`SELECT action, count(*)::int AS n FROM audit.events GROUP BY action`);
    const counts = Object.fromEntries(rows.map((r) => [r.action, r.n]));
    expect(counts['auth.login']).toBeGreaterThan(0);
    expect(counts['auth.login_failed']).toBeGreaterThan(0);
    expect(counts['auth.mfa_enabled']).toBe(1);
  });
});

/** The TOTP secret is only shown once at enrolment; the test re-derives it by decrypting the stored seed. */
async function currentSecretFromAudit(): Promise<string> {
  const { rows } = await infra.ownerPool.query('SELECT id, totp_secret_enc FROM users WHERE email = $1', [OWNER.email]);
  return open(t.config.kek, rows[0].totp_secret_enc, `totp:${rows[0].id}`);
}
