import request from 'supertest';
import type TestAgent from 'supertest/lib/agent.js';
import { ApprovalsService } from '../../src/approvals/approvals.service.js';
import { hashPassword } from '../../src/auth/password.js';
import { totp } from '../../src/auth/totp.js';
import { newId } from '../../src/common/ids.js';
import { DB, type Db } from '../../src/database/database.module.js';
import { createOwner, type Infra, login, startApp, startInfra, type TestApp } from './harness.js';

let infra: Infra;
let t: TestApp;
let agent: TestAgent;
let csrf: string;
let userId: string;
let projectId: string;
let repoId: string;
let secret: string;
/** A code from 10 minutes ahead: never valid now (outside the ±1 step window). */
const wrongCode = () => totp(secret, Date.now() + 10 * 60_000);

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
  ({ agent, csrf, user: { id: userId } } = await login(t));
  const p = await agent.post('/api/v1/projects').set('x-csrf-token', csrf).send({ key: 'API', name: 'API project' });
  expect(p.status).toBe(201);
  projectId = p.body.id;
  const r = await agent
    .post(`/api/v1/projects/${projectId}/repositories`)
    .set('x-csrf-token', csrf)
    .send({ fullName: 'acme/api', defaultBranch: 'main', enabled: true });
  expect(r.status).toBe(201);
  repoId = r.body.id;
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

const post = (path: string, body: object = {}) => agent.post(path).set('x-csrf-token', csrf).send(body);

async function newTask(title = 'Build it') {
  const res = await post(`/api/v1/projects/${projectId}/tasks`, {
    kind: 'task', title, requiredRole: 'backend', repositoryId: repoId, criteria: [{ ref: 'AC1', text: 'it works' }],
  });
  expect(res.status).toBe(201);
  return res.body as { id: string; key: string; version: number };
}

const transition = (id: string, body: object, version?: number | string) => {
  const req = agent.post(`/api/v1/tasks/${id}/transitions`).set('x-csrf-token', csrf);
  if (version !== undefined) req.set('If-Match', typeof version === 'number' ? `"${version}"` : version);
  return req.send(body);
};

async function requestApproval(kind: 'resume_escalated' | 'scope_change', subjectId: string) {
  const db = t.app.get<Db>(DB);
  return db.transaction((tx) =>
    t.app.get(ApprovalsService).request(tx, {
      projectId, kind, subjectType: 'task', subjectId, summary: `${kind} for ${subjectId}`, details: {},
      requestedBy: { type: 'system', component: 'test' },
    }),
  );
}

describe('projects and tasks API', () => {
  it('creates and lists projects, requirements and tasks; the board filters', async () => {
    expect((await agent.get('/api/v1/projects')).body.items.map((p: { key: string }) => p.key)).toContain('API');
    expect((await agent.get(`/api/v1/projects/${projectId}`)).body).toMatchObject({ key: 'API', status: 'active' });
    expect((await agent.get('/api/v1/projects/0193f2c1-7b2a-7cc0-8f00-000000000099')).status).toBe(404);
    expect((await post(`/api/v1/projects/${projectId}/requirements`, { title: 'Req', bodyMd: '# Req' })).body).toMatchObject({ revision: 1 });
    expect((await agent.get(`/api/v1/projects/${projectId}/requirements`)).body.items).toHaveLength(1);

    const a = await newTask('Board A');
    await newTask('Board B');
    await agent.get(`/api/v1/tasks/${a.id}`); // detail route works
    // Move A to CANCELLED through the API so the board has two statuses.
    expect((await transition(a.id, { to: 'CANCELLED', reason: 'not needed' }, 0)).status).toBe(200);
    const created = await agent.get(`/api/v1/projects/${projectId}/tasks`).query({ status: 'CREATED', q: 'board' });
    expect(created.body.items.map((x: { title: string }) => x.title)).toEqual(['Board B']);
    const cancelled = await agent.get(`/api/v1/projects/${projectId}/tasks`).query({ status: 'CANCELLED' });
    expect(cancelled.body.items.map((x: { title: string }) => x.title)).toEqual(['Board A']);
    expect((await agent.get(`/api/v1/projects/${projectId}/tasks`).query({ status: 'NOPE' })).status).toBe(400);
  });

  it('returns the task detail with its version as an ETag', async () => {
    const task = await newTask();
    const res = await agent.get(`/api/v1/tasks/${task.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.etag).toBe('"0"');
    expect(res.body).toMatchObject({ task: { id: task.id, status: 'CREATED' }, criteria: [{ ref: 'AC1' }], dependsOn: [], dependents: [] });
  });

  it('adds and removes dependencies; cycles are 409', async () => {
    const [a, b] = [await newTask('dep A'), await newTask('dep B')];
    expect((await post(`/api/v1/tasks/${a.id}/dependencies`, { dependsOnId: b.id })).status).toBe(204);
    const cycle = await post(`/api/v1/tasks/${b.id}/dependencies`, { dependsOnId: a.id });
    expect([cycle.status, cycle.body.code]).toEqual([409, 'DEPENDENCY_CYCLE']);
    expect((await agent.delete(`/api/v1/tasks/${a.id}/dependencies/${b.id}`).set('x-csrf-token', csrf)).status).toBe(204);
    expect((await agent.get(`/api/v1/tasks/${a.id}`)).body.dependsOn).toEqual([]);
  });
});

describe('step-up before TOTP enrolment (final review, Important 4)', () => {
  it('a step-up kind is refused until the owner enrols TOTP; other kinds need no code', async () => {
    const task = await newTask();
    const resume = await requestApproval('resume_escalated', task.id);
    const refused = await post(`/api/v1/approvals/${resume.id}/approve`);
    expect([refused.status, refused.body.code]).toEqual([401, 'MFA_REQUIRED']);
    const scope = await requestApproval('scope_change', task.id);
    expect((await post(`/api/v1/approvals/${scope.id}/approve`)).body).toMatchObject({ status: 'approved', mfaVerified: false });
  });
});

describe('roles (final review, Important 2)', () => {
  async function loginAs(role: 'viewer' | 'maintainer') {
    const email = `${role}@aether.test`;
    await infra.ownerPool.query(
      `INSERT INTO users (id, email, display_name, role, password_hash) VALUES ($1, $2, $3, $4, $5)`,
      [newId(), email, role, role, await hashPassword('another long passphrase')],
    );
    const a = request.agent(t.app.getHttpServer());
    const res = await a.post('/api/v1/auth/login').send({ email, password: 'another long passphrase' });
    expect(res.status).toBe(200);
    return { a, token: res.body.csrfToken as string };
  }

  it('a viewer reads but cannot change anything; only an owner decides approvals', async () => {
    const task = await newTask();
    const approval = await requestApproval('scope_change', task.id);
    const v = await loginAs('viewer');
    expect((await v.a.get(`/api/v1/projects/${projectId}/tasks`)).status).toBe(200);
    expect((await v.a.get(`/api/v1/approvals/${approval.id}`)).status).toBe(200);
    const vPost = (path: string, body: object = {}) => v.a.post(path).set('x-csrf-token', v.token).send(body);
    expect([
      (await vPost('/api/v1/projects', { key: 'VIEW', name: 'x' })).status,
      (await vPost(`/api/v1/projects/${projectId}/tasks`, { kind: 'task', title: 'x' })).status,
      (await v.a.post(`/api/v1/tasks/${task.id}/transitions`).set('x-csrf-token', v.token).set('If-Match', '"0"').send({ to: 'CANCELLED' })).status,
      (await vPost(`/api/v1/approvals/${approval.id}/approve`)).status,
    ]).toEqual([403, 403, 403, 403]);

    const m = await loginAs('maintainer');
    expect((await m.a.post(`/api/v1/projects/${projectId}/tasks`).set('x-csrf-token', m.token).send({ kind: 'task', title: 'by maintainer' })).status).toBe(201);
    expect((await m.a.post(`/api/v1/approvals/${approval.id}/approve`).set('x-csrf-token', m.token).send({})).status).toBe(403);
    // Humans act as the PO in the state machine, so only the owner moves tasks by hand.
    expect((await m.a.post(`/api/v1/tasks/${task.id}/transitions`).set('x-csrf-token', m.token).set('If-Match', '"0"').send({ to: 'CANCELLED' })).status).toBe(403);
    expect((await agent.get(`/api/v1/approvals/${approval.id}`)).body.status).toBe('pending');
  });
});

describe('with TOTP enrolled', () => {
  beforeAll(async () => {
    secret = (await post('/api/v1/auth/totp/enroll')).body.secret as string;
    expect((await post('/api/v1/auth/totp/verify', { code: totp(secret) })).status).toBe(204);
  });

describe('transitions API', () => {
  it('If-Match missing → 428; stale → 412', async () => {
    const task = await newTask();
    const missing = await transition(task.id, { to: 'CANCELLED', reason: 'x' });
    expect([missing.status, missing.body.code]).toEqual([428, 'PRECONDITION_REQUIRED']);
    const stale = await transition(task.id, { to: 'CANCELLED', reason: 'x' }, 5);
    expect([stale.status, stale.body.code]).toEqual([412, 'VERSION_CONFLICT']);
    expect((await transition(task.id, { to: 'CANCELLED', reason: 'x' }, 'garbage')).status).toBe(400);
  });

  it('PO {to: MERGED} → 409 INVALID_TRANSITION, never a silent no-op (Review Focus 5)', async () => {
    const task = await newTask();
    const res = await transition(task.id, { to: 'MERGED' }, 0);
    expect([res.status, res.body.code]).toEqual([409, 'INVALID_TRANSITION']);
    expect((await agent.get(`/api/v1/tasks/${task.id}/transitions`)).body.items).toEqual([]);
  });

  it('PO cancels a READY task; the history shows the human actor', async () => {
    const task = await newTask();
    await infra.ownerPool.query(`UPDATE tasks SET status = 'READY' WHERE id = $1`, [task.id]);
    const res = await transition(task.id, { to: 'CANCELLED', reason: 'descoped' }, 0);
    expect(res.status).toBe(200);
    expect(res.headers.etag).toBe('"1"');
    expect(res.body).toMatchObject({ status: 'CANCELLED', version: 1 });
    const history = await agent.get(`/api/v1/tasks/${task.id}/transitions`);
    expect(history.body.items).toEqual([expect.objectContaining({ fromStatus: 'READY', toStatus: 'CANCELLED', actor: { type: 'human', userId } })]);
  });

  it('unblocking an ESCALATED task needs an approved resume_escalated approval', async () => {
    const task = await newTask();
    await infra.ownerPool.query(`UPDATE tasks SET status = 'BLOCKED', status_before_block = 'PLANNING', blocked_reason = 'ESCALATED' WHERE id = $1`, [task.id]);
    const without = await transition(task.id, { to: 'PLANNING' }, 0);
    expect([without.status, without.body.code]).toEqual([409, 'GUARD_FAILED']);

    const approval = await requestApproval('resume_escalated', task.id);
    const pending = await transition(task.id, { to: 'PLANNING', approvalId: approval.id }, 0);
    expect(pending.status).toBe(409); // requested but not yet decided

    expect((await post(`/api/v1/approvals/${approval.id}/approve`, { note: 'go on', totpCode: totp(secret) })).body).toMatchObject({ status: 'approved', decidedBy: userId });
    const ok = await transition(task.id, { to: 'PLANNING', approvalId: approval.id }, 0);
    expect([ok.status, ok.body.status, ok.body.blockedReason]).toEqual([200, 'PLANNING', null]);
  });
});

describe('approvals API', () => {
  it('lists, reads and decides an approval exactly once', async () => {
    const task = await newTask();
    const approval = await requestApproval('scope_change', task.id);
    const list = await agent.get('/api/v1/approvals').query({ status: 'pending', projectId });
    expect(list.body.items.map((a: { id: string }) => a.id)).toContain(approval.id);
    expect((await agent.get(`/api/v1/approvals/${approval.id}`)).body).toMatchObject({ kind: 'scope_change', status: 'pending' });
    expect((await post(`/api/v1/approvals/${approval.id}/reject`, { note: 'no' })).body).toMatchObject({ status: 'rejected', decisionNote: 'no' });
    const again = await post(`/api/v1/approvals/${approval.id}/approve`);
    expect(again.status).toBe(409);
    expect((await agent.get(`/api/v1/approvals/${approval.id}`)).body.status).toBe('rejected');
    expect((await post('/api/v1/approvals/0193f2c1-7b2a-7cc0-8f00-000000000099/approve')).status).toBe(404);
  });

  it('every mutation needs the CSRF token', async () => {
    const task = await newTask();
    const approval = await requestApproval('scope_change', task.id);
    const noCsrf = [
      await agent.post('/api/v1/projects').send({ key: 'NOCSRF', name: 'x' }),
      await agent.post(`/api/v1/projects/${projectId}/tasks`).send({ kind: 'task', title: 'x' }),
      await agent.post(`/api/v1/tasks/${task.id}/transitions`).set('If-Match', '"0"').send({ to: 'CANCELLED' }),
      await agent.post(`/api/v1/approvals/${approval.id}/approve`).send({}),
    ];
    expect(noCsrf.map((r) => r.status)).toEqual([403, 403, 403, 403]);
    expect((await t.http.get(`/api/v1/projects/${projectId}`)).status).toBe(401); // and a session
  });
});

  it('step-up checks the code and records MFA', async () => {
    const task = await newTask();
    const approval = await requestApproval('resume_escalated', task.id);
    const noCode = await post(`/api/v1/approvals/${approval.id}/approve`);
    expect([noCode.status, noCode.body.code]).toEqual([401, 'MFA_REQUIRED']);
    expect((await post(`/api/v1/approvals/${approval.id}/approve`, { totpCode: wrongCode() })).status).toBe(401);
    const ok = await post(`/api/v1/approvals/${approval.id}/approve`, { totpCode: totp(secret) });
    expect(ok.body).toMatchObject({ status: 'approved', mfaVerified: true });
  });

  // Last: it locks step-up for this owner.
  it('step-up attempts are rate limited (final review, Important 3)', async () => {
    const task = await newTask();
    const approval = await requestApproval('resume_escalated', task.id);
    for (let i = 0; i < 5; i++) expect((await post(`/api/v1/approvals/${approval.id}/approve`, { totpCode: wrongCode() })).status).toBe(401);
    const locked = await post(`/api/v1/approvals/${approval.id}/approve`, { totpCode: totp(secret) });
    expect([locked.status, locked.body.code]).toEqual([429, 'RATE_LIMITED']);
    expect((await agent.get(`/api/v1/approvals/${approval.id}`)).body.status).toBe('pending');
  });
});
