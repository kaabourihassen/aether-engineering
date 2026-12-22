import { decodeJwt, decodeProtectedHeader } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { GithubAppConfig } from '../../src/config/config.js';
import { AppAuth } from '../../src/github/app-auth.js';
import { GithubClient, GithubError } from '../../src/github/github.client.js';
import { TokenBroker } from '../../src/github/token-broker.js';
import { FakeGithub } from '../support/fake-github.js';

const fake = new FakeGithub();
let config: GithubAppConfig;
const sleeps: number[] = [];
let clock = Date.now();

function makeClient(): { client: GithubClient; broker: TokenBroker } {
  const auth = new AppAuth(config, () => clock);
  const client = new GithubClient(config, auth, { sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); }, now: () => clock, random: () => 0.5 });
  return { client, broker: new TokenBroker(client, () => clock) };
}

beforeAll(async () => {
  await fake.start();
  config = { appId: fake.appId, slug: 'aether-test', apiUrl: fake.url, privateKeyPem: fake.privateKeyPem, webhookSecret: 'w'.repeat(40) };
  fake.installations = [{ id: 77, account: { login: 'acme', type: 'Organization' }, permissions: { metadata: 'read', contents: 'write' }, events: [], repository_selection: 'selected' }];
  fake.repos = [{ id: 5, full_name: 'acme/five', default_branch: 'main', private: false, installationId: 77 }];
});
afterAll(() => fake.stop());
beforeEach(() => {
  fake.reset();
  sleeps.length = 0;
  clock = Date.now();
});

describe('GitHub App JWT, client and token broker (IN-73)', () => {
  it('the JWT is RS256 with iss = app id, iat 60 s in the past and exp ≤ 10 min', async () => {
    const jwt = await new AppAuth(config, () => clock).jwt();
    expect(decodeProtectedHeader(jwt).alg).toBe('RS256');
    const claims = decodeJwt(jwt);
    const now = Math.floor(clock / 1000);
    expect(claims.iss).toBe(String(fake.appId));
    expect(claims.iat).toBe(now - 60);
    expect(claims.exp! - now).toBeLessThanOrEqual(600);
    expect(claims.exp! - now).toBeGreaterThan(0);
  });

  it('a token is minted with repository_ids and permissions and cached until 5 min before expiry', async () => {
    const { broker } = makeClient();
    const scope = { installationId: 77, repositoryIds: [5], permissions: { contents: 'read' as const } };
    const a = await broker.token(scope);
    const b = await broker.token(scope);
    expect(a).toBe(b);
    expect(fake.minted).toHaveLength(1);
    expect(fake.minted[0]!.body).toEqual({ repository_ids: [5], permissions: { contents: 'read' } });
    clock += 56 * 60 * 1000; // the token now expires in 4 minutes
    const c = await broker.token(scope);
    expect(c).not.toBe(a);
    expect(fake.minted).toHaveLength(2);
  });

  it('different permission sets get different tokens', async () => {
    const { broker } = makeClient();
    const read = await broker.token({ installationId: 77, repositoryIds: [5], permissions: { contents: 'read' } });
    const write = await broker.token({ installationId: 77, repositoryIds: [5], permissions: { contents: 'write' } });
    expect(read).not.toBe(write);
    expect(fake.minted).toHaveLength(2);
  });

  it('502 twice then 200 succeeds after 3 requests', async () => {
    const { client } = makeClient();
    fake.failNext(502, 2);
    const res = await client.request<unknown[]>('GET', '/app/installations', { auth: 'app' });
    expect(res.status).toBe(200);
    expect(fake.requests).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
  });

  it('429 with retry-after 1 waits and retries', async () => {
    const { client } = makeClient();
    fake.failNext(429, 1, { 'retry-after': '1' });
    const res = await client.request('GET', '/app/installations', { auth: 'app' });
    expect(res.status).toBe(200);
    expect(sleeps).toEqual([1000]);
  });

  it('a rate limit longer than 60 s fails RATE_LIMITED without waiting', async () => {
    const { client } = makeClient();
    fake.failNext(429, 1, { 'retry-after': '120' });
    const err = await client.request('GET', '/app/installations', { auth: 'app' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubError);
    expect((err as GithubError).code).toBe('RATE_LIMITED');
    expect(sleeps).toEqual([]);
  });

  it('5 consecutive failures open the circuit: the 6th call fails CIRCUIT_OPEN without a request', async () => {
    const { client } = makeClient();
    fake.failNext(500, 20);
    for (let i = 0; i < 5; i++) {
      const err = await client.request('GET', '/app/installations', { auth: 'app', installationId: 77, retries: 0 }).catch((e: unknown) => e);
      expect((err as GithubError).code).toBe('UPSTREAM_GITHUB');
    }
    const before = fake.requests.length;
    const err = await client.request('GET', '/app/installations', { auth: 'app', installationId: 77 }).catch((e: unknown) => e);
    expect((err as GithubError).code).toBe('CIRCUIT_OPEN');
    expect(fake.requests.length).toBe(before);
    clock += 61_000; // the circuit half-opens after 60 s
    fake.reset();
    const ok = await client.request('GET', '/app/installations', { auth: 'app', installationId: 77 });
    expect(ok.status).toBe(200);
  });

  it('a 401 body containing the token is scrubbed from the error message', async () => {
    const { client } = makeClient();
    const token = 'ghs_' + 'A1b2C3d4'.repeat(5);
    fake.failNext(401, 1, {}, { message: `Bad credentials for ${token}` });
    const err = (await client.request('GET', '/installation/repositories', { auth: { token } }).catch((e: unknown) => e)) as GithubError;
    expect(err).toBeInstanceOf(GithubError);
    expect(err.status).toBe(401);
    expect(err.message).not.toContain(token);
    expect(JSON.stringify(err)).not.toContain(token);
  });

  it('a 404 is NOT_FOUND and is not retried', async () => {
    const { client } = makeClient();
    const err = (await client.request('GET', '/app/installations/999', { auth: 'app' }).catch((e: unknown) => e)) as GithubError;
    expect(err.code).toBe('NOT_FOUND');
    expect(fake.requests).toHaveLength(1);
  });

  it('x-ratelimit-remaining is recorded per installation', async () => {
    const { client } = makeClient();
    fake.failNext(200, 1, { 'x-ratelimit-remaining': '1234' }, []);
    await client.request('GET', '/app/installations', { auth: 'app', installationId: 77 });
    expect(client.rateLimitRemaining(77)).toBe(1234);
  });

  it('every request carries the GitHub API headers', async () => {
    const { client } = makeClient();
    await client.request('GET', '/app/installations', { auth: 'app' });
    expect(fake.requests[0]!.authorization).toMatch(/^Bearer ey/);
  });
});
