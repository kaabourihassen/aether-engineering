import type TestAgent from 'supertest/lib/agent.js';
import { FakeGithub } from '../support/fake-github.js';
import { createOwner, type Infra, login, startApp, startInfra, type TestApp } from './harness.js';

const PROFILE = { sandboxImage: 'node', install: { argv: ['npm', 'ci'] }, suites: { unit: { argv: ['npm', 'test'] } } };

let infra: Infra;
let fake: FakeGithub;
let t: TestApp;
let bare: TestApp;
let agent: TestAgent;
let csrf: string;
let projectId: string;

export function githubEnv(f: FakeGithub): Record<string, string> {
  return { GITHUB_APP_ID: String(f.appId), GITHUB_APP_SLUG: 'aether-test', GITHUB_APP_PRIVATE_KEY: f.privateKeyPem, GITHUB_WEBHOOK_SECRET: 'whsec-'.padEnd(40, 'x'), GITHUB_API_URL: f.url };
}

beforeAll(async () => {
  fake = await new FakeGithub().start();
  fake.installations = [
    { id: 101, account: { login: 'acme', type: 'Organization' }, permissions: { metadata: 'read', contents: 'write', pull_requests: 'write' }, events: ['push', 'pull_request'], repository_selection: 'selected' },
    { id: 202, account: { login: 'other', type: 'User' }, permissions: { metadata: 'read' }, events: [], repository_selection: 'all' },
  ];
  fake.repos = [
    { id: 9001, full_name: 'acme/shop', default_branch: 'trunk', private: false, installationId: 101 },
    { id: 9002, full_name: 'acme/billing', default_branch: 'main', private: true, installationId: 101 },
    { id: 9100, full_name: 'other/thing', default_branch: 'main', private: false, installationId: 202 },
  ];
  infra = await startInfra();
  t = await startApp(infra, githubEnv(fake));
  bare = await startApp(infra);
  await createOwner(t);
  ({ agent, csrf } = await login(t));
  const p = await agent.post('/api/v1/projects').set('x-csrf-token', csrf).send({ key: 'GH', name: 'GitHub project' });
  expect(p.status).toBe(201);
  projectId = p.body.id;
});
afterAll(async () => {
  await t?.close();
  await bare?.close();
  await infra?.stop();
  await fake?.stop();
});

const post = (path: string, body: object = {}) => agent.post(path).set('x-csrf-token', csrf).send(body);

describe('GitHub installations and connect (IN-74)', () => {
  it('listing installations upserts them', async () => {
    const res = await agent.get('/api/v1/github/installations');
    expect(res.status).toBe(200);
    expect(res.body.items.map((i: { installationId: number }) => i.installationId).sort()).toEqual([101, 202]);
    const { rows } = await infra.ownerPool.query('SELECT installation_id, account_login, permissions FROM github_installations ORDER BY installation_id');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ installation_id: '101', account_login: 'acme', permissions: { metadata: 'read', contents: 'write', pull_requests: 'write' } });
    // A second sync updates in place.
    fake.installations[1]!.account.login = 'renamed';
    await agent.get('/api/v1/github/installations');
    const again = await infra.ownerPool.query('SELECT account_login FROM github_installations WHERE installation_id = 202');
    expect(again.rows).toEqual([{ account_login: 'renamed' }]);
    expect((await infra.ownerPool.query('SELECT count(*)::int AS n FROM github_installations')).rows[0].n).toBe(2);
  });

  it("an installation's repositories are listed with a metadata-read token scoped to that installation", async () => {
    fake.reset();
    const res = await agent.get('/api/v1/github/installations/101/repositories');
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([
      { githubRepoId: 9001, fullName: 'acme/shop', defaultBranch: 'trunk', private: false },
      { githubRepoId: 9002, fullName: 'acme/billing', defaultBranch: 'main', private: true },
    ]);
    expect(fake.minted).toHaveLength(1);
    expect(fake.minted[0]!.body).toEqual({ permissions: { metadata: 'read' } });
    expect(fake.requests.find((r) => r.path === '/app/installations/101/access_tokens')).toBeDefined();
    expect(JSON.stringify(res.body)).not.toContain('ghs_');
  });

  it('connecting a GitHub repository stores source github, the https clone URL, the default branch from GitHub and enabled false', async () => {
    fake.reset();
    const res = await post(`/api/v1/projects/${projectId}/repositories`, { installationId: 101, githubRepoId: 9001, executionProfile: PROFILE });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      source: 'github', fullName: 'acme/shop', defaultBranch: 'trunk', enabled: false, githubRepoId: 9001,
      cloneUrl: 'https://github.com/acme/shop.git', executionProfile: PROFILE,
    });
    expect(fake.minted[0]!.body).toEqual({ repository_ids: [9001], permissions: { metadata: 'read' } });
    const { rows } = await infra.ownerPool.query(
      `SELECT r.installation_id = i.id AS linked FROM repositories r JOIN github_installations i ON i.installation_id = 101 WHERE r.id = $1`, [res.body.id],
    );
    expect(rows).toEqual([{ linked: true }]);
    const audit = await infra.ownerPool.query(`SELECT data FROM audit.events WHERE action = 'repository.connected' AND subject_id = $1`, [res.body.id]);
    expect(audit.rows[0].data).toEqual({ source: 'github', fullName: 'acme/shop', githubRepoId: 9001 });
  });

  it('a GitHub repository without an execution profile is connected with no profile', async () => {
    const res = await post(`/api/v1/projects/${projectId}/repositories`, { installationId: 101, githubRepoId: 9002 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ source: 'github', fullName: 'acme/billing', executionProfile: {}, enabled: false });
  });

  it('connecting the same repository twice → 409 ALREADY_EXISTS', async () => {
    const res = await post(`/api/v1/projects/${projectId}/repositories`, { installationId: 101, githubRepoId: 9001 });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ALREADY_EXISTS');
  });

  it('a repository the installation cannot see → 404', async () => {
    const res = await post(`/api/v1/projects/${projectId}/repositories`, { installationId: 101, githubRepoId: 9100 });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });

  it('GitHub failing during connect → 502 UPSTREAM_GITHUB and nothing stored', async () => {
    fake.reset();
    fake.failNext(502, 10);
    const before = (await infra.ownerPool.query('SELECT count(*)::int AS n FROM repositories')).rows[0].n;
    const res = await post(`/api/v1/projects/${projectId}/repositories`, { installationId: 202, githubRepoId: 9100 });
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('UPSTREAM_GITHUB');
    expect((await infra.ownerPool.query('SELECT count(*)::int AS n FROM repositories')).rows[0].n).toBe(before);
    fake.reset();
  });

  it('the local form still works unchanged (IN-12: cloneUrl + executionProfile, enabled from the body)', async () => {
    const res = await post(`/api/v1/projects/${projectId}/repositories`, {
      fullName: 'local/thing', defaultBranch: 'main', enabled: true, cloneUrl: 'file:///var/lib/aether/sources/thing.git', executionProfile: PROFILE,
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ source: 'local', enabled: true, installationId: null, githubRepoId: null });
    const audit = await infra.ownerPool.query(`SELECT 1 FROM audit.events WHERE action = 'repository.registered' AND subject_id = $1`, [res.body.id]);
    expect(audit.rowCount).toBe(1);
  });

  it('without GitHub configuration the GitHub routes answer 503 GITHUB_NOT_CONFIGURED', async () => {
    const { agent: a, csrf: c } = await login(bare);
    const list = await a.get('/api/v1/github/installations');
    expect(list.status).toBe(503);
    expect(list.body.code).toBe('GITHUB_NOT_CONFIGURED');
    const connect = await a.post(`/api/v1/projects/${projectId}/repositories`).set('x-csrf-token', c).send({ installationId: 101, githubRepoId: 9001 });
    expect(connect.status).toBe(503);
    expect(connect.body.code).toBe('GITHUB_NOT_CONFIGURED');
  });

  it('PATCH updates the execution profile (validated), sensitive paths and protected branches, with version check', async () => {
    const created = await post(`/api/v1/projects/${projectId}/repositories`, { fullName: 'local/patch', defaultBranch: 'main', enabled: false, cloneUrl: 'https://example.com/x.git', executionProfile: PROFILE });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const patch = (body: object, version?: number) => {
      const r = agent.patch(`/api/v1/repositories/${id}`).set('x-csrf-token', csrf);
      if (version !== undefined) r.set('If-Match', `"${version}"`);
      return r.send(body);
    };
    expect((await patch({ sensitivePaths: ['infra/**'] })).status).toBe(428);
    const bad = await patch({ executionProfile: { ...PROFILE, sandboxImage: 'ubuntu' } }, created.body.version);
    expect(bad.status).toBe(400);
    const ok = await patch({ sensitivePaths: ['infra/**'], protectedBranches: ['main', 'release/*'], executionProfile: { ...PROFILE, install: { argv: ['npm', 'install'] } } }, created.body.version);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ sensitivePaths: ['infra/**'], protectedBranches: ['main', 'release/*'], executionProfile: { install: { argv: ['npm', 'install'] } }, version: created.body.version + 1 });
    const stale = await patch({ sensitivePaths: [] }, created.body.version);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('VERSION_CONFLICT');
    const audit = await infra.ownerPool.query(`SELECT data FROM audit.events WHERE action = 'repository.updated' AND subject_id = $1`, [id]);
    expect(audit.rows[0].data).toEqual({ fields: ['executionProfile', 'protectedBranches', 'sensitivePaths'] });
  });
});
