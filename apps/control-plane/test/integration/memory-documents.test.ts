import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Actor } from '../../src/audit/audit-hash.js';
import { sha256Hex } from '../../src/common/ids.js';
import { MemoryService } from '../../src/memory/memory.service.js';
import { PoliciesSync } from '../../src/memory/policies-sync.js';
import { ProjectsService } from '../../src/projects/projects.service.js';
import { bearer, createOwner, type Infra, startApp, startInfra, type TestApp } from './harness.js';

const REPO_AGENTS_DIR = join(import.meta.dirname, '..', '..', '..', '..', 'agents');
const MODEL = 'BAAI/bge-large-en-v1.5';
const vec = (hot = 0) => Array.from({ length: 1024 }, (_, i) => (i === hot ? 1 : 0));

let infra: Infra;
let t: TestApp;
let memory: MemoryService;
let projectId: string;
const po: Actor = { type: 'system', component: 'test' };
const svc = () => bearer(t.config.serviceTokens.agentRuntime);

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
  memory = t.app.get(MemoryService);
  const owner = (await infra.ownerPool.query(`SELECT id FROM users LIMIT 1`)).rows[0].id as string;
  projectId = (await t.app.get(ProjectsService).create({ key: 'MEM', name: 'Memory' }, { type: 'human', userId: owner })).id;
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

const outboxFor = async (documentId: string) =>
  (await infra.ownerPool.query(`SELECT destination, payload FROM outbox_events WHERE payload->>'documentId' = $1`, [documentId])).rows;
const chunksOf = async (documentId: string) =>
  (await infra.ownerPool.query(`SELECT scope, project_id, embedding_model, ordinal FROM memory_chunks WHERE document_id = $1 ORDER BY ordinal`, [documentId])).rows;
const postChunks = (body: object) => t.http.post('/internal/v1/memory/chunks').set(svc()).send(body);

async function projectDoc(bodyMd = 'Branches are named feature/AE-n-slug.', extra: object = {}) {
  return memory.createDocument({ scope: 'project', projectId, kind: 'convention', title: 'Branch naming', bodyMd, source: { type: 'test' }, ...extra }, po);
}

describe('memory documents and index jobs', () => {
  it('an active document is audited and queued for indexing via the outbox; a proposed one is not queued', async () => {
    const doc = await projectDoc();
    expect(doc.contentSha256).toBe(sha256Hex(doc.bodyMd));
    expect(await outboxFor(doc.id)).toEqual([
      { destination: 'queue:memory-index', payload: expect.objectContaining({ schemaVersion: '1', documentId: doc.id, contentSha256: doc.contentSha256 }) },
    ]);
    const audit = await infra.ownerPool.query(`SELECT count(*)::int AS n FROM audit.events WHERE action = 'memory.document_created' AND subject_id = $1`, [doc.id]);
    expect(audit.rows[0].n).toBe(1);
    const proposed = await projectDoc('ADR draft', { kind: 'adr', status: 'proposed' });
    expect(await outboxFor(proposed.id)).toEqual([]);
  });

  it('the indexer reads a document by id with the service token only', async () => {
    const doc = await projectDoc('Read me');
    const res = await t.http.get(`/internal/v1/memory/documents/${doc.id}`).set(svc());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: doc.id, kind: 'convention', title: 'Branch naming', bodyMd: 'Read me', contentSha256: doc.contentSha256 });
    expect((await t.http.get(`/internal/v1/memory/documents/${doc.id}`)).status).toBe(401);
    expect((await t.http.get('/internal/v1/memory/documents/0193f2c1-7b2a-7cc0-8f00-0000000000ff').set(svc())).status).toBe(404);
  });

  it('chunks are stored with the document scope copied in, replaced atomically on re-post, and the index sha recorded', async () => {
    const doc = await projectDoc('One\n\nTwo');
    const body = (n: number) => ({
      documentId: doc.id, contentSha256: doc.contentSha256, embeddingModel: MODEL,
      chunks: Array.from({ length: n }, (_, i) => ({ ordinal: i, content: `part ${i}`, tokenCount: 2, embedding: vec(i) })),
    });
    expect((await postChunks(body(2))).body).toEqual({ chunks: 2 });
    expect(await chunksOf(doc.id)).toEqual([
      { scope: 'project', project_id: projectId, embedding_model: MODEL, ordinal: 0 },
      { scope: 'project', project_id: projectId, embedding_model: MODEL, ordinal: 1 },
    ]);
    expect((await postChunks(body(1))).status).toBe(200);
    expect(await chunksOf(doc.id)).toHaveLength(1);
    const { rows } = await infra.ownerPool.query('SELECT indexed_sha256, indexed_at FROM memory_documents WHERE id = $1', [doc.id]);
    expect(rows[0].indexed_sha256).toBe(doc.contentSha256);
    expect(rows[0].indexed_at).not.toBeNull();
  });

  it('a stale sha or another embedding model is refused and stores nothing (Review Focus 3, 4)', async () => {
    const doc = await projectDoc('Fresh content');
    const chunk = { ordinal: 0, content: 'x', tokenCount: 1, embedding: vec() };
    const stale = await postChunks({ documentId: doc.id, contentSha256: 'f'.repeat(64), embeddingModel: MODEL, chunks: [chunk] });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'VERSION_CONFLICT', reason: 'MEMORY_INDEX_STALE' });
    const model = await postChunks({ documentId: doc.id, contentSha256: doc.contentSha256, embeddingModel: 'other-model', chunks: [chunk] });
    expect(model.status).toBe(409);
    expect(model.body).toMatchObject({ code: 'VERSION_CONFLICT', reason: 'EMBEDDING_MODEL_MISMATCH' });
    expect(await chunksOf(doc.id)).toEqual([]);
  });

  it('a superseded document stops accepting chunks; its successor is queued (Review Focus 3)', async () => {
    const v1 = await projectDoc('Version one');
    const v2 = await projectDoc('Version two', { supersedesId: v1.id });
    const { rows } = await infra.ownerPool.query('SELECT id, status FROM memory_documents WHERE id = ANY($1) ORDER BY created_at', [[v1.id, v2.id]]);
    expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({ [v1.id]: 'superseded', [v2.id]: 'active' });
    expect(await outboxFor(v2.id)).toHaveLength(1);
    const late = await postChunks({ documentId: v1.id, contentSha256: v1.contentSha256, embeddingModel: MODEL, chunks: [{ ordinal: 0, content: 'x', tokenCount: 1, embedding: vec() }] });
    expect(late.status).toBe(409);
    expect(late.body.reason).toBe('MEMORY_INDEX_STALE');
  });
});

describe('organization policy seed (IN-28)', () => {
  const policyDocs = async () =>
    (await infra.ownerPool.query(
      `SELECT id, kind, title, status, body_md FROM memory_documents WHERE source->>'type' = 'policy_file' AND source->>'path' = 'policies/pr-template.md' ORDER BY created_at`,
    )).rows;

  it('boot creates the PR template as an active organization document, verbatim from the file', async () => {
    const [doc] = await policyDocs();
    expect(doc).toMatchObject({ kind: 'pr_template', title: 'Pull request template', status: 'active' });
    const file = readFileSync(join(REPO_AGENTS_DIR, 'policies', 'pr-template.md'), 'utf8');
    expect(file).toContain(doc.body_md.trim());
    expect(doc.body_md).toContain('### Acceptance criteria');
  });

  it('a second sync is a no-op; an edited file supersedes the document', async () => {
    const sync = t.app.get(PoliciesSync);
    expect(await sync.sync(REPO_AGENTS_DIR)).toEqual({ created: [], superseded: [] });
    const dir = mkdtempSync(join(tmpdir(), 'aether-policies-'));
    cpSync(REPO_AGENTS_DIR, dir, { recursive: true });
    const f = join(dir, 'policies', 'pr-template.md');
    writeFileSync(f, readFileSync(f, 'utf8') + '\nOne more rule.\n');
    expect(await sync.sync(dir)).toEqual({ created: ['policies/pr-template.md'], superseded: ['policies/pr-template.md'] });
    const docs = await policyDocs();
    expect(docs.map((d) => d.status)).toEqual(['superseded', 'active']);
  });
});
