import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { bearer, createOwner, type Infra, login, startApp, startInfra, type TestApp } from './harness.js';

let infra: Infra;
let t: TestApp;
let po: Awaited<ReturnType<typeof login>>;
let executor: Server;
let seq = 0;

/** The executor's artifact store, by sha256 (a stub of GET /v1/admin/artifacts/{sha}). */
const stored = new Map<string, Buffer>();
let executorStatus = 200;
const seen: { auth?: string }[] = [];

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

beforeAll(async () => {
  executor = createServer((req, res) => {
    seen.push({ auth: req.headers.authorization });
    const m = /^\/v1\/admin\/artifacts\/([0-9a-f]{64})$/.exec(req.url ?? '');
    const bytes = m ? stored.get(m[1]!) : undefined;
    if (executorStatus !== 200) {
      res.writeHead(executorStatus, { 'content-type': 'application/problem+json' }).end(JSON.stringify({ code: 'BOOM', detail: 'down' }));
    } else if (!bytes) {
      res.writeHead(404, { 'content-type': 'application/problem+json' }).end(JSON.stringify({ code: 'NOT_FOUND', detail: 'no artifact' }));
    } else {
      res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(bytes);
    }
  });
  await new Promise<void>((r) => executor.listen(0, '127.0.0.1', r));
  infra = await startInfra();
  t = await startApp(infra, { EXECUTOR_URL: `http://127.0.0.1:${(executor.address() as AddressInfo).port}` });
  await createOwner(t);
  po = await login(t);
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
  await new Promise((r) => executor?.close(r));
});

async function claimedRun(): Promise<{ id: string; token: string }> {
  const res = await po.agent.post('/api/v1/runs').set('x-csrf-token', po.csrf).set('Idempotency-Key', `rl-${++seq}`).send({ agentKey: 'echo', purpose: 'test', input: {} });
  const claim = await t.http.post(`/internal/v1/runs/${res.body.id}/claim`).set(bearer(t.config.serviceTokens.agentRuntime)).send({ workerId: 'w', runtimeVersion: '0.1.0' });
  return { id: res.body.id as string, token: claim.body.capabilityToken as string };
}

const started = (toolCallId: string, step: number) => ({ eventId: randomUUID(), at: '2026-12-23T10:00:00.000Z', step, type: 'tool_call_started', toolCallId, tool: 'fs.read', inputDigest: 'sha256:abc' });
const finished = (toolCallId: string, step: number, extra: Record<string, unknown> = {}) => ({
  eventId: randomUUID(), at: '2026-12-23T10:00:01.500Z', step, type: 'tool_call_finished', toolCallId, ok: false, errorCode: 'NOT_FOUND', durationMs: 1500, outputPreview: '<img src=x onerror=alert(1)>', ...extra,
});

async function ingest(run: { id: string; token: string }, events: unknown[]) {
  const res = await t.http.post(`/internal/v1/runs/${run.id}/events`).set(bearer(run.token)).send({ events });
  expect(res.status).toBe(202);
}

async function artifact(bytes: Buffer, mediaType: string, rowSha = sha(bytes)): Promise<string> {
  const id = randomUUID();
  stored.set(sha(bytes), bytes);
  await infra.ownerPool.query(
    `INSERT INTO artifacts (id, kind, media_type, size_bytes, sha256, storage_path, redacted) VALUES ($1, 'stdout', $2, $3, $4, $5, true)`,
    [id, mediaType, bytes.length, rowSha, `artifacts/2026/12/${rowSha}`],
  );
  return id;
}

describe('tool call detail (doc 09 /runs/{id}/tool-calls/{toolCallId})', () => {
  it('pairs the started and finished events of a tool call', async () => {
    const run = await claimedRun();
    const callId = randomUUID();
    await ingest(run, [started(callId, 3), finished(callId, 3)]);
    const res = await po.agent.get(`/api/v1/runs/${run.id}/tool-calls/${callId}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      toolCallId: callId, tool: 'fs.read', step: 3, startedAt: '2026-12-23T10:00:00.000Z', inputDigest: 'sha256:abc',
      finishedAt: '2026-12-23T10:00:01.500Z', ok: false, errorCode: 'NOT_FOUND', durationMs: 1500, outputPreview: '<img src=x onerror=alert(1)>',
    });
  });

  it('a call still running has null finish fields', async () => {
    const run = await claimedRun();
    const callId = randomUUID();
    await ingest(run, [started(callId, 1)]);
    const res = await po.agent.get(`/api/v1/runs/${run.id}/tool-calls/${callId}`);
    expect(res.body).toMatchObject({ toolCallId: callId, finishedAt: null, ok: null, errorCode: null, durationMs: null, outputPreview: null });
  });

  it("is 404 for an unknown call or another run's call, 400 for a malformed id, 401 for an agent token", async () => {
    const run = await claimedRun();
    const other = await claimedRun();
    const callId = randomUUID();
    await ingest(other, [started(callId, 1)]);
    expect((await po.agent.get(`/api/v1/runs/${run.id}/tool-calls/${callId}`)).status).toBe(404);
    expect((await po.agent.get(`/api/v1/runs/${run.id}/tool-calls/${randomUUID()}`)).status).toBe(404);
    expect((await po.agent.get(`/api/v1/runs/${run.id}/tool-calls/nope`)).status).toBe(400);
    expect((await t.http.get(`/api/v1/runs/${other.id}/tool-calls/${callId}`).set(bearer(other.token))).status).toBe(401);
  });
});

describe('artifacts (doc 09 /artifacts/{id}, /content)', () => {
  it('metadata never exposes the storage path', async () => {
    const id = await artifact(Buffer.from('ok\n'), 'text/plain');
    const res = await po.agent.get(`/api/v1/artifacts/${id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id, kind: 'stdout', mediaType: 'text/plain', sizeBytes: 3, redacted: true, projectId: null, runId: null });
    expect(JSON.stringify(res.body)).not.toContain('artifacts/2026');
    expect(Object.keys(res.body)).not.toContain('storagePath');
  });

  it('content is an attachment with nosniff and a type that never renders active content', async () => {
    const html = Buffer.from('<script>alert(1)</script>');
    const id = await artifact(html, 'text/html');
    const res = await po.agent.get(`/api/v1/artifacts/${id}/content`).buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.headers['content-disposition']).toBe(`attachment; filename="stdout-${id}.txt"`);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect((res.body as Buffer).equals(html)).toBe(true);
    expect(seen.at(-1)?.auth).toBe(`Bearer ${t.config.serviceTokens.executor}`);

    const json = await artifact(Buffer.from('{"a":1}'), 'application/json');
    const j = await po.agent.get(`/api/v1/artifacts/${json}/content`);
    expect(j.headers['content-type']).toBe('application/octet-stream');
    expect(j.headers['content-disposition']).toBe(`attachment; filename="stdout-${json}.bin"`);
  });

  it('bytes that do not hash to the recorded sha256 are 502 ARTIFACT_INTEGRITY', async () => {
    const real = Buffer.from('real');
    const id = await artifact(real, 'text/plain');
    stored.set(sha(real), Buffer.from('tampered'));
    const res = await po.agent.get(`/api/v1/artifacts/${id}/content`);
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('ARTIFACT_INTEGRITY');
  });

  it('maps executor 404 to 404 and an executor outage to 503; unknown, malformed and agent-token calls are refused', async () => {
    const id = await artifact(Buffer.from('gone'), 'text/plain');
    stored.clear();
    expect((await po.agent.get(`/api/v1/artifacts/${id}/content`)).status).toBe(404);
    executorStatus = 500;
    try {
      const down = await po.agent.get(`/api/v1/artifacts/${id}/content`);
      expect(down.status).toBe(503);
      expect(down.body.code).toBe('UPSTREAM_EXECUTOR');
    } finally {
      executorStatus = 200;
    }
    expect((await po.agent.get(`/api/v1/artifacts/${randomUUID()}`)).status).toBe(404);
    expect((await po.agent.get(`/api/v1/artifacts/${randomUUID()}/content`)).status).toBe(404);
    expect((await po.agent.get('/api/v1/artifacts/nope')).status).toBe(400);
    const run = await claimedRun();
    expect((await t.http.get(`/api/v1/artifacts/${id}`).set(bearer(run.token))).status).toBe(401);
    expect((await t.http.get(`/api/v1/artifacts/${id}/content`).set(bearer(run.token))).status).toBe(401);
  });
});
