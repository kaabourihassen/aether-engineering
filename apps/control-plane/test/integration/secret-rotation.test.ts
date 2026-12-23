import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { canonicalJson } from '@aether/contracts';
import { open, seal } from '../../src/auth/crypto-box.js';
import { CapabilityTokensService } from '../../src/auth/capability-tokens.service.js';
import { totp } from '../../src/auth/totp.js';
import { bearer, createOwner, type Infra, login, OWNER, startApp, startInfra, type TestApp } from './harness.js';

// M7d (M7 AC 5, IN-123): while a secret is rotated, the control plane also accepts its previous value where values
// issued or stored under it are still in use.
let infra: Infra;
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await infra.ownerPool.query(text, params)).rows as T[];
const kek = () => randomBytes(32).toString('base64');
const ed25519 = () => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

beforeAll(async () => {
  infra = await startInfra();
});
afterAll(async () => {
  await infra?.stop();
});

/** Runs `fn` against an app started with `env`, then stops it. */
async function withApp<T>(env: Record<string, string>, fn: (t: TestApp) => Promise<T>): Promise<T> {
  const t = await startApp(infra, env);
  try {
    return await fn(t);
  } finally {
    await t.close();
  }
}

describe('KEK', () => {
  it('a KEK rotation re-seals every TOTP seed and audits kek.rotated', async () => {
    const k1 = kek();
    const k2 = kek();
    const secret = await withApp({ KEK: k1 }, async (t) => {
      await createOwner(t);
      const { agent, csrf } = await login(t);
      const s = (await agent.post('/api/v1/auth/totp/enroll').set('x-csrf-token', csrf)).body.secret as string;
      expect((await agent.post('/api/v1/auth/totp/verify').set('x-csrf-token', csrf).send({ code: totp(s) })).status).toBe(204);
      return s;
    });
    const sealedRows = () => q<{ id: string; totp_secret_enc: Buffer }>('SELECT id, totp_secret_enc FROM users WHERE totp_secret_enc IS NOT NULL');

    await withApp({ KEK: k2, KEK_PREVIOUS: k1 }, async (t) => {
      await login(t, totp(secret));
      for (const r of await sealedRows()) expect(open(Buffer.from(k2, 'base64'), r.totp_secret_enc, `totp:${r.id}`)).toBe(secret);
      const audits = await q<{ data: { resealed: number; unreadable: number } }>("SELECT data FROM audit.events WHERE action = 'kek.rotated'");
      expect(audits.map((a) => a.data)).toEqual([{ resealed: 1, unreadable: 0 }]);
    });
    // After the rotation: the new KEK alone; a second start with the same pair re-seals nothing and audits nothing.
    await withApp({ KEK: k2 }, (t) => login(t, totp(secret)));
    await withApp({ KEK: k2, KEK_PREVIOUS: k1 }, async () => {
      expect(await q("SELECT 1 FROM audit.events WHERE action = 'kek.rotated'")).toHaveLength(1);
    });
  });

  it('a seed that opens with neither KEK does not stop the start: it is counted unreadable', async () => {
    const [u] = await q<{ id: string }>('SELECT id FROM users WHERE email = $1', [OWNER.email]);
    await infra.ownerPool.query('UPDATE users SET totp_secret_enc = $1 WHERE id = $2', [seal(randomBytes(32), 'JBSWY3DPEHPK3PXP', `totp:${u!.id}`), u!.id]);
    await withApp({ KEK: kek(), KEK_PREVIOUS: kek() }, async () => {
      const [a] = await q<{ data: { resealed: number; unreadable: number } }>("SELECT data FROM audit.events WHERE action = 'kek.rotated' ORDER BY seq DESC LIMIT 1");
      expect(a!.data).toEqual({ resealed: 0, unreadable: 1 });
    });
  });
});

describe('token signing key', () => {
  it('a token signed with the previous key is accepted until the previous key is removed', async () => {
    const a = ed25519();
    const b = ed25519();
    const claims = { sub: `run:${randomUUID()}`, agt: 'echo@1', tools: [], net: 'none' as const };
    // A token issued before the rotation (its audience is both the control plane and the executor).
    const issued = await withApp({ TOKEN_SIGNING_KEY: a }, async (t) => (await t.app.get(CapabilityTokensService).issue(claims)).token);
    await withApp({ TOKEN_SIGNING_KEY: b, TOKEN_SIGNING_KEY_PREVIOUS: a }, async (t) => {
      const jwks = (await t.http.get('/internal/v1/.well-known/jwks.json').set(bearer(t.config.serviceTokens.executor))).body as { keys: { kid: string }[] };
      expect(jwks.keys).toHaveLength(2);
      expect(new Set(jwks.keys.map((k) => k.kid)).size).toBe(2);
      const fresh = await t.app.get(CapabilityTokensService).issue(claims);
      expect(JSON.parse(Buffer.from(fresh.token.split('.')[0]!, 'base64url').toString()).kid).toBe(t.app.get(CapabilityTokensService).kid);
      await expect(t.app.get(CapabilityTokensService).verify(issued)).resolves.toBeDefined();
    });
    await withApp({ TOKEN_SIGNING_KEY: b }, async (t) => {
      const jwks = (await t.http.get('/internal/v1/.well-known/jwks.json').set(bearer(t.config.serviceTokens.executor))).body as { keys: unknown[] };
      expect(jwks.keys).toHaveLength(1);
      await expect(t.app.get(CapabilityTokensService).verify(issued)).rejects.toThrow();
    });
  });
});

describe('evidence key', () => {
  it('evidence signed with the previous key is accepted', async () => {
    const e1 = randomBytes(32).toString('base64url');
    const unsigned = {
      id: randomUUID(), workspaceId: randomUUID(), runId: randomUUID(), headSha: 'a'.repeat(40), suite: 'unit', argv: ['npm', 'test'],
      sandboxImage: 'aether/sandbox-node:0.1.0', startedAt: '2026-12-22T10:11:12.345Z', durationMs: 1, exitCode: 0,
      timedOut: false, dirty: false, scriptsChanged: false, freshInstall: true,
      artifacts: {
        stdout: { sha256: 'b'.repeat(64), sizeBytes: 1, storagePath: `artifacts/2026/12/${'b'.repeat(64)}` },
        stderr: { sha256: 'c'.repeat(64), sizeBytes: 0, storagePath: `artifacts/2026/12/${'c'.repeat(64)}` },
      },
    };
    const body = { ...unsigned, executorSignature: createHmac('sha256', Buffer.from(e1, 'utf8')).update(canonicalJson(unsigned)).digest('hex') };
    const post = (t: TestApp) => t.http.post('/internal/v1/evidence/test-runs').set(bearer(t.config.serviceTokens.executor)).send(body);
    // Past the signature check, the unknown workspace is refused 403; a bad signature is 401.
    await withApp({ EVIDENCE_SIGNING_KEY: randomBytes(32).toString('base64url'), EVIDENCE_SIGNING_KEY_PREVIOUS: e1 }, async (t) => expect((await post(t)).status).toBe(403));
    await withApp({ EVIDENCE_SIGNING_KEY: randomBytes(32).toString('base64url') }, async (t) => {
      const res = await post(t);
      expect([res.status, res.body.code]).toEqual([401, 'EVIDENCE_SIGNATURE_INVALID']);
    });
  });
});

describe('GitHub webhook secret', () => {
  it('a webhook signed with the previous secret is accepted', async () => {
    const w1 = 'whsec-old-'.padEnd(40, 'o');
    const w2 = 'whsec-new-'.padEnd(40, 'n');
    const appKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const github = { GITHUB_APP_ID: '1', GITHUB_APP_SLUG: 'aether-test', GITHUB_APP_PRIVATE_KEY: appKey, GITHUB_API_URL: 'http://127.0.0.1:9' };
    const deliver = (t: TestApp, secret: string) => {
      const body = JSON.stringify({ zen: 'rotate' });
      return t.http.post('/webhooks/github').set('content-type', 'application/json').set('x-github-event', 'ping').set('x-github-delivery', randomUUID())
        .set('x-hub-signature-256', `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`).send(body);
    };
    await withApp({ ...github, GITHUB_WEBHOOK_SECRET: w2, GITHUB_WEBHOOK_SECRET_PREVIOUS: w1 }, async (t) => {
      expect((await deliver(t, w1)).status).toBe(202);
      expect((await deliver(t, w2)).status).toBe(202);
    });
    await withApp({ ...github, GITHUB_WEBHOOK_SECRET: w2 }, async (t) => {
      expect((await deliver(t, w1)).status).toBe(401);
      expect((await deliver(t, w2)).status).toBe(202);
    });
  });
});
