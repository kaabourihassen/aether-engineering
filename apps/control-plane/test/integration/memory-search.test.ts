import type { Actor } from '../../src/audit/audit-hash.js';
import { newId } from '../../src/common/ids.js';
import { ProjectsService } from '../../src/projects/projects.service.js';
import { TasksService } from '../../src/tasks/tasks.service.js';
import { bearer, createOwner, type Infra, login, startApp, startInfra, type TestApp } from './harness.js';
import { executorUp } from './runtime-sim.js';

/**
 * AC 6 / IN-27: scoped hybrid search. Vectors are hand-made one-hot unit vectors so ranking is deterministic without an
 * embedding model: e(i) has a 1 at index i. The query vector is e(0).
 */
const MODEL = 'BAAI/bge-large-en-v1.5';
const e = (hot: number) => Array.from({ length: 1024 }, (_, i) => (i === hot ? 1 : 0));
const lit = (v: number[]) => `[${v.join(',')}]`;

let infra: Infra;
let t: TestApp;
let po: Awaited<ReturnType<typeof login>>;
let seq = 0;
let A: string;
let B: string;
let story: string;
let t1: string;
let t2: string;

type Scope = 'organization' | 'project' | 'task';
async function seed(opts: {
  scope: Scope; projectId?: string; taskId?: string; kind?: string; title: string; content: string; hot: number;
  status?: string; pinned?: boolean; model?: string;
}): Promise<string> {
  const id = newId();
  await infra.ownerPool.query(
    `INSERT INTO memory_documents (id, scope, project_id, task_id, kind, title, body_md, source, status, pinned, content_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'{"type":"test"}',$8,$9,$10)`,
    [id, opts.scope, opts.projectId ?? null, opts.taskId ?? null, opts.kind ?? 'convention', opts.title, opts.content, opts.status ?? 'active', opts.pinned ?? false, 'c'.repeat(64)],
  );
  await infra.ownerPool.query(
    `INSERT INTO memory_chunks (id, document_id, scope, project_id, task_id, ordinal, content, token_count, embedding, embedding_model)
     VALUES ($1,$2,$3,$4,$5,0,$6,10,$7,$8)`,
    [newId(), id, opts.scope, opts.projectId ?? null, opts.taskId ?? null, opts.content, lit(e(opts.hot)), opts.model ?? MODEL],
  );
  return id;
}

/** A claimed run bound to a project (and task) — M2d's scheduler sets these; here the row is set before the claim. */
async function runToken(agentKey: string, projectId?: string, taskId?: string): Promise<string> {
  const res = await po.agent.post('/api/v1/runs').set('x-csrf-token', po.csrf).set('Idempotency-Key', `s-${++seq}`).send({ agentKey, purpose: 'test', input: {} });
  expect(res.status).toBe(201);
  await infra.ownerPool.query('UPDATE agent_runs SET project_id = $2, task_id = $3 WHERE id = $1', [res.body.id, projectId ?? null, taskId ?? null]);
  const c = await t.http.post(`/internal/v1/runs/${res.body.id}/claim`).set(bearer(t.config.serviceTokens.agentRuntime)).send({ workerId: 'w', runtimeVersion: '0.1.0' });
  expect(c.status).toBe(200);
  return c.body.capabilityToken as string;
}

const search = (token: string, body: Record<string, unknown> = {}) =>
  t.http.post('/internal/v1/memory/search').set(bearer(token)).send({ query: 'branch naming rules', queryEmbedding: e(0), embeddingModel: MODEL, ...body });
const titles = (res: { body: { hits: { title: string }[] } }) => res.body.hits.map((h) => h.title);

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
  po = await login(t);
  const owner: Actor = { type: 'human', userId: (await infra.ownerPool.query('SELECT id FROM users LIMIT 1')).rows[0].id };
  const projects = t.app.get(ProjectsService);
  A = (await projects.create({ key: 'PA', name: 'Project A' }, owner)).id;
  B = (await projects.create({ key: 'PB', name: 'Project B' }, owner)).id;
  const tasks = t.app.get(TasksService);
  story = (await tasks.create(A, { kind: 'story', title: 'Story S' }, owner)).id;
  t1 = (await tasks.create(A, { kind: 'task', title: 'T1', parentId: story }, owner)).id;
  t2 = (await tasks.create(A, { kind: 'task', title: 'T2', parentId: story }, owner)).id;

  await seed({ scope: 'organization', kind: 'standard', title: 'ORG standard', content: 'General coding standard', hot: 7 });
  await seed({ scope: 'project', projectId: A, title: 'A branch naming', content: 'Branch naming rules: feature/AE-n-slug', hot: 0 });
  await seed({ scope: 'project', projectId: B, title: 'B branch naming', content: 'Branch naming rules: secret B conventions', hot: 0 });
  await seed({ scope: 'project', projectId: B, kind: 'adr', title: 'B pinned ADR', content: 'B architecture', hot: 9, pinned: true });
  await seed({ scope: 'project', projectId: A, kind: 'adr', title: 'A pinned ADR', content: 'A architecture', hot: 10, pinned: true });
  await seed({ scope: 'task', projectId: A, taskId: story, kind: 'handoff', title: 'Story S note', content: 'Story level handoff', hot: 3 });
  await seed({ scope: 'task', projectId: A, taskId: t1, kind: 'handoff', title: 'T1 note', content: 'T1 handoff', hot: 4 });
  await seed({ scope: 'task', projectId: A, taskId: t2, kind: 'handoff', title: 'T2 note', content: 'T2 handoff', hot: 0 });
  await seed({ scope: 'project', projectId: A, kind: 'adr', title: 'A proposed ADR', content: 'Branch naming rules proposal', hot: 0, status: 'proposed' });
  await seed({ scope: 'project', projectId: A, title: 'A superseded', content: 'Branch naming rules old', hot: 0, status: 'superseded' });
  await seed({ scope: 'project', projectId: A, title: 'A other model', content: 'Branch naming rules other', hot: 0, model: 'other-model' });
  await seed({ scope: 'project', projectId: A, title: 'A text only', content: 'Branch naming rules in plain words', hot: 500 });
});
beforeEach(() => executorUp(t)); // IN-58: developer runs are claimable only while Docker is up
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

describe('memory search scope (AC 6, IN-27)', () => {
  it('a run for project A never sees project B, even when B matches best (Review Focus 1)', async () => {
    const res = await search(await runToken('backend-developer', A));
    expect(res.status).toBe(200);
    expect(titles(res)).toContain('A branch naming');
    expect(titles(res)).toContain('ORG standard');
    expect(titles(res).filter((x) => x.startsWith('B '))).toEqual([]);
    expect(res.body.pinned.map((p: { title: string }) => p.title)).toEqual(['A pinned ADR']);
  });

  it('a crafted body naming another project or scope is rejected, never honoured (Review Focus 1)', async () => {
    const token = await runToken('backend-developer', A);
    for (const crafted of [{ projectId: B }, { scope: 'project' }, { taskId: t2 }]) {
      const res = await search(token, crafted);
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('CONTRACT_VIOLATION');
    }
  });

  it('a task run sees its task and parent story memory, never a sibling task (Review Focus 2)', async () => {
    const res = await search(await runToken('backend-developer', A, t1), { k: 50 });
    expect(titles(res)).toEqual(expect.arrayContaining(['T1 note', 'Story S note']));
    expect(titles(res)).not.toContain('T2 note');
  });

  it('a project run without a task sees no task memory', async () => {
    const res = await search(await runToken('backend-developer', A), { k: 50 });
    expect(titles(res).filter((x) => x.includes('note'))).toEqual([]);
  });

  it('only active documents of the deployment model are searched (Review Focus 4)', async () => {
    const res = await search(await runToken('backend-developer', A), { k: 50 });
    expect(titles(res)).not.toContain('A proposed ADR');
    expect(titles(res)).not.toContain('A superseded');
    expect(titles(res)).not.toContain('A other model');
  });

  it('a query embedded by another model is refused', async () => {
    const res = await search(await runToken('backend-developer', A), { embeddingModel: 'other-model' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'VERSION_CONFLICT', reason: 'EMBEDDING_MODEL_MISMATCH' });
  });

  it('ranks by vector and full text together; text-only matches still appear; k limits hits; kinds filter', async () => {
    const token = await runToken('backend-developer', A);
    const all = await search(token, { k: 50 });
    expect(titles(all)[0]).toBe('A branch naming'); // nearest in-scope vector (e(0)) and a full-text match
    // Every other in-scope vector is equally far from e(0); only full text separates them, so the text match is second.
    expect(titles(all)[1]).toBe('A text only'); // vector far away (e(500))
    expect((await search(token, { k: 1 })).body.hits).toHaveLength(1);
    expect(titles(await search(token, { kinds: ['standard'], k: 50 }))).toEqual(['ORG standard']);
  });

  it('a run whose tools exclude memory.search is forbidden; a finished run cannot search', async () => {
    const echo = await search(await runToken('echo', A));
    expect(echo.status).toBe(403);
    const token = await runToken('backend-developer', A);
    const runId = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()).sub.replace('run:', '');
    await infra.ownerPool.query(`UPDATE agent_runs SET status = 'SUCCEEDED', finished_at = now() WHERE id = $1`, [runId]);
    const done = await search(token);
    expect(done.status).toBe(409);
    expect(done.body.code).toBe('RUN_NOT_ACTIVE');
  });
});
