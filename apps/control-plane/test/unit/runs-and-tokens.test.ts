import { generateKeyPairSync } from 'node:crypto';
import { RateLimiter } from '../../src/auth/rate-limiter.js';
import { CapabilityTokensService } from '../../src/auth/capability-tokens.service.js';
import type { AppConfig } from '../../src/config/config.js';
import type { RunStatus } from '../../src/database/schema.js';
import { canTransition, infraRetryDelayMs, statusFromResult, TERMINAL_STATUSES } from '../../src/runs/run-state.js';

const ALL: RunStatus[] = ['QUEUED', 'CLAIMED', 'RUNNING', 'PAUSED', 'SUCCEEDED', 'FAILED', 'NEEDS_HUMAN', 'BLOCKED', 'CANCELLED', 'LOST'];

describe('run state machine', () => {
  it('terminal states have no outgoing transitions', () => {
    for (const t of TERMINAL_STATUSES) for (const to of ALL) expect(canTransition(t, to)).toBe(false);
  });

  it('a run can only be claimed from QUEUED', () => {
    for (const from of ALL) expect(canTransition(from, 'CLAIMED')).toBe(from === 'QUEUED');
  });

  it('cannot jump from QUEUED straight to a result', () => {
    for (const to of ['SUCCEEDED', 'FAILED', 'RUNNING', 'LOST'] as RunStatus[]) expect(canTransition('QUEUED', to)).toBe(false);
  });

  it('a queued run can be parked PAUSED (project pause, M6c)', () => {
    expect(canTransition('QUEUED', 'PAUSED')).toBe(true);
  });

  it('maps every runtime result status', () => {
    expect(statusFromResult('succeeded')).toBe('SUCCEEDED');
    expect(statusFromResult('needs_human')).toBe('NEEDS_HUMAN');
    expect(statusFromResult('paused')).toBe('PAUSED');
  });

  it('backs off exponentially, capped', () => {
    expect([1, 2, 3].map(infraRetryDelayMs)).toEqual([5_000, 10_000, 20_000]);
    expect(infraRetryDelayMs(30)).toBe(300_000);
  });
});

describe('RateLimiter', () => {
  it('allows max hits per window then blocks until the window resets', () => {
    let now = 0;
    const rl = new RateLimiter(3, 1000, () => now);
    expect([rl.take('k'), rl.take('k'), rl.take('k'), rl.take('k')]).toEqual([true, true, true, false]);
    now = 1001;
    expect(rl.take('k')).toBe(true);
  });
});

describe('capability tokens', () => {
  const pem = (k = generateKeyPairSync('ed25519')) => k.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const service = (key = pem(), ttl = 900) =>
    new CapabilityTokensService({ tokenSigningKeyPem: key, CAPABILITY_TOKEN_TTL_SECONDS: ttl } as AppConfig);

  it('issues tokens that verify with run id, tools and scope', async () => {
    const svc = service();
    const { token } = await svc.issue({ sub: 'run:0193f2c1-7b2a-7cc0-8f00-000000000001', agt: 'echo@0.1.0', tools: ['ws.read'], prj: 'p1', net: 'none' });
    const v = await svc.verify(token);
    expect(v.runId).toBe('0193f2c1-7b2a-7cc0-8f00-000000000001');
    expect(v.tools).toEqual(['ws.read']);
    expect(v.prj).toBe('p1');
  });

  it('rejects tokens signed by another key, tampered tokens and non-run subjects', async () => {
    const a = service();
    const b = service();
    const { token } = await a.issue({ sub: 'run:x', agt: 'echo@0.1.0', tools: [], net: 'none' });
    await expect(b.verify(token)).rejects.toThrow();
    const [h, p, s] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p!, 'base64url').toString()), tools: ['git.push'] })).toString('base64url');
    await expect(a.verify(`${h}.${forged}.${s}`)).rejects.toThrow();
    const { token: notRun } = await a.issue({ sub: 'user:x', agt: 'echo@0.1.0', tools: [], net: 'none' });
    await expect(a.verify(notRun)).rejects.toThrow(/not a run/);
  });

  it('refuses non-Ed25519 signing keys', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(() => service(rsa)).toThrow(/Ed25519/);
  });

  it('publishes a JWKS with the public key only', async () => {
    const { keys } = await service().jwks();
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA' });
    expect(keys[0]).not.toHaveProperty('d');
  });
});
