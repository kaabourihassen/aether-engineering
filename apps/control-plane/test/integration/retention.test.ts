import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { RetentionJob } from '../../src/retention/retention.job.js';
import { bearer, createOwner, type Infra, login, startApp, startInfra, type TestApp } from './harness.js';

// M7b (IN-121): U-16 retention — run events (with the tool payloads they carry) and artifact content after 90 days.
let infra: Infra;
let t: TestApp;
let executor: Server;
let po: Awaited<ReturnType<typeof login>>;
let seq = 0;
const stored = new Map<string, Buffer>();
const deleted: string[] = [];
const executorSays = { recent: new Set<string>(), down: false, reject: false };
const DAY = 86_400_000;
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const q = async <T>(text: string, values: unknown[] = []) => (await infra.ownerPool.query(text, values)).rows as T[];

beforeAll(async () => {
  executor = createServer((req, res) => {
    const m = /^\/v1\/admin\/artifacts\/([0-9a-f]{64})$/.exec(req.url ?? '');
    const problem = (status: number, code: string) => {
      res.writeHead(status, { 'content-type': 'application/problem+json' });
      res.end(JSON.stringify({ type: 'about:blank', title: code, status, code, detail: code }));
    };
    if (!m) return problem(404, 'NOT_FOUND');
    if (executorSays.down) return problem(503, 'UPSTREAM_ERROR');
    if (executorSays.reject && req.method === 'DELETE') return problem(401, 'UNAUTHENTICATED');
    const key = m[1]!;
    if (req.method === 'GET') {
      const bytes = stored.get(key);
      if (!bytes) return problem(404, 'NOT_FOUND');
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return res.end(bytes);
    }
    if (req.method === 'DELETE') {
      if (executorSays.recent.has(key)) return problem(409, 'ARTIFACT_RECENT');
      if (!stored.delete(key)) return problem(404, 'NOT_FOUND');
      deleted.push(key);
      res.writeHead(204);
      return res.end();
    }
    return problem(404, 'NOT_FOUND');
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
  const res = await po.agent.post('/api/v1/runs').set('x-csrf-token', po.csrf).set('Idempotency-Key', `ret-${++seq}`).send({ agentKey: 'echo', purpose: 'test', input: {} });
  const claim = await t.http.post(`/internal/v1/runs/${res.body.id}/claim`).set(bearer(t.config.serviceTokens.agentRuntime)).send({ workerId: 'w', runtimeVersion: '0.1.0' });
  return { id: res.body.id as string, token: claim.body.capabilityToken as string };
}
const toolEvent = (at: Date) => ({ eventId: randomUUID(), at: at.toISOString(), step: 1, type: 'tool_call_finished', toolCallId: randomUUID(), ok: true, durationMs: 1, outputPreview: 'payload' });

async function artifact(bytes: Buffer, createdAt: Date): Promise<string> {
  const id = randomUUID();
  stored.set(sha(bytes), bytes);
  await q(
    `INSERT INTO artifacts (id, kind, media_type, size_bytes, sha256, storage_path, redacted, created_at) VALUES ($1, 'stdout', 'text/plain', $2, $3, $4, true, $5)`,
    [id, bytes.length, sha(bytes), `artifacts/x/${sha(bytes)}`, createdAt],
  );
  return id;
}
const tick = (now = new Date()) => t.app.get(RetentionJob).tick(now);

describe('retention (U-16, IN-121)', () => {
  it('deletes run events and tool payloads past retention and keeps the rest', async () => {
    const run = await claimedRun();
    const now = new Date();
    // An old month with its own partition (dropped whole) and an old event in the default partition (deleted).
    const old = new Date(now.getTime() - 150 * DAY);
    await q(`SELECT aether_run_events_create_partition(date_trunc('month', $1::timestamptz AT TIME ZONE 'UTC'))`, [old]);
    const [inPartition, inDefault, young] = [toolEvent(old), toolEvent(new Date(now.getTime() - 100 * DAY)), toolEvent(new Date(now.getTime() - 10 * DAY))];
    const res = await t.http.post(`/internal/v1/runs/${run.id}/events`).set(bearer(run.token)).send({ events: [inPartition, inDefault, young] });
    expect(res.body).toEqual({ accepted: 3 });

    const result = await tick(now);
    expect(result).toMatchObject({ partitionsDropped: 1 });
    expect(result!.runEventsDeleted).toBeGreaterThanOrEqual(1);
    const left = await q<{ id: string }>('SELECT id FROM run_events WHERE run_id = $1', [run.id]);
    expect(left.map((r) => r.id)).toEqual([young.eventId]);
    const [audit] = await q<{ data: Record<string, number> }>("SELECT data FROM audit.events WHERE action = 'retention.applied' ORDER BY seq DESC LIMIT 1");
    expect(audit!.data).toMatchObject({ partitionsDropped: 1, runEventsDays: 90 });
  });

  it("purges an expired artifact's content, keeps its row and answers 410", async () => {
    const bytes = Buffer.from(`expired ${randomUUID()}`);
    const id = await artifact(bytes, new Date(Date.now() - 100 * DAY));
    const result = await tick();
    expect(result!.artifactsPurged).toBeGreaterThanOrEqual(1);
    expect(deleted).toContain(sha(bytes));
    expect((await q<{ purged_at: Date | null }>('SELECT purged_at FROM artifacts WHERE id = $1', [id]))[0]!.purged_at).not.toBeNull();
    expect((await po.agent.get(`/api/v1/artifacts/${id}`)).status).toBe(200);
    const content = await po.agent.get(`/api/v1/artifacts/${id}/content`);
    expect(content.status).toBe(410);
    expect(content.body.code).toBe('ARTIFACT_EXPIRED');
  });

  it('a sha still used by a younger artifact keeps its bytes', async () => {
    const bytes = Buffer.from(`shared ${randomUUID()}`);
    const oldId = await artifact(bytes, new Date(Date.now() - 100 * DAY));
    const youngId = await artifact(bytes, new Date(Date.now() - 1 * DAY));
    await tick();
    expect(deleted).not.toContain(sha(bytes));
    expect((await po.agent.get(`/api/v1/artifacts/${oldId}/content`)).status).toBe(410);
    expect((await po.agent.get(`/api/v1/artifacts/${youngId}/content`)).status).toBe(200);
  });

  it('an executor that refuses (recent file or unavailable) leaves the row purged and logs no error loop', async () => {
    const recent = Buffer.from(`recent ${randomUUID()}`);
    const down = Buffer.from(`down ${randomUUID()}`);
    executorSays.recent.add(sha(recent));
    const a = await artifact(recent, new Date(Date.now() - 100 * DAY));
    await tick();
    expect(stored.has(sha(recent))).toBe(true);
    executorSays.down = true;
    const b = await artifact(down, new Date(Date.now() - 100 * DAY));
    const result = await tick();
    executorSays.down = false;
    expect(result).toBeDefined(); // the tick completed
    for (const id of [a, b]) expect((await q<{ purged_at: Date | null }>('SELECT purged_at FROM artifacts WHERE id = $1', [id]))[0]!.purged_at).not.toBeNull();
    expect(t.logs.text()).not.toContain('retention.failed');
    // The files the executor kept are retried on the next tick and deleted once it agrees.
    executorSays.recent.clear();
    const retry = await tick();
    expect(retry!.artifactFilesDeleted).toBeGreaterThanOrEqual(2);
    expect(stored.has(sha(recent)) || stored.has(sha(down))).toBe(false);
  });

  // M7b final review: a pass that deletes data is always audited, whatever the executor answers.
  it('an executor that rejects the delete (401) keeps the bytes for the next pass and the pass is still audited', async () => {
    const bytes = Buffer.from(`rejected ${randomUUID()}`);
    await artifact(bytes, new Date(Date.now() - 100 * DAY));
    executorSays.reject = true;
    const result = await tick();
    executorSays.reject = false;
    expect(result).toBeDefined();
    expect(result!.artifactFilesKept).toBeGreaterThanOrEqual(1);
    expect(stored.has(sha(bytes))).toBe(true);
    const [audit] = await q<{ data: Record<string, number> }>("SELECT data FROM audit.events WHERE action = 'retention.applied' ORDER BY seq DESC LIMIT 1");
    expect(audit!.data.artifactFilesKept).toBeGreaterThanOrEqual(1);
    expect((await tick())!.artifactFilesDeleted).toBeGreaterThanOrEqual(1);
    expect(stored.has(sha(bytes))).toBe(false);
  });

  it('a failed pass is audited as retention.failed, and a held lock fails it in seconds instead of stalling', async () => {
    const old = new Date(Date.now() - 200 * DAY);
    await q(`SELECT aether_run_events_create_partition(date_trunc('month', $1::timestamptz AT TIME ZONE 'UTC'))`, [old]);
    const holder = await infra.ownerPool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE run_events IN ACCESS SHARE MODE'); // as a running pg_dump holds it
      const started = Date.now();
      expect(await tick()).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(20_000);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const [failed] = await q<{ data: { error: string } }>("SELECT data FROM audit.events WHERE action = 'retention.failed' ORDER BY seq DESC LIMIT 1");
    expect(failed!.data.error).toMatch(/lock timeout/);
    expect(t.logs.text()).toContain('retention.failed');
    expect(await tick()).toBeDefined(); // the next pass, without the lock, drops it
  });
});
