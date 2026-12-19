/**
 * Cross-language walking skeleton: the REAL Python agent runtime (bullmq-python consumer) against the REAL control
 * plane (bullmq-node producer), over real Redis and Postgres.
 *
 *  - U-12 spike: validates that bullmq-python consumes jobs produced by bullmq-node.
 *  - M1 AC: run completes with ≥3 heartbeats and ≥5 events.
 *  - M1 AC: killing the worker mid-run → reaper marks the attempt LOST → a new attempt completes.
 *  - M2c AC 6 (pipeline): an active memory document is indexed by the Python indexer through a stub TEI server.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { MemoryService } from '../../src/memory/memory.service.js';
import { ProjectsService } from '../../src/projects/projects.service.js';
import { createOwner, type Infra, login, startApp, startInfra, type TestApp, waitFor } from './harness.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..', '..');

let infra: Infra;
let t: TestApp;
let baseUrl: string;
let po: Awaited<ReturnType<typeof login>>;
const workers: ChildProcess[] = [];
let tei: Server;
let teiUrl: string;
const teiInputs: string[] = [];

/** A deterministic, normalised 1024-dim vector per input: stands in for TEI's /embed (IN-24 wire protocol). */
function fakeEmbedding(text: string): number[] {
  const h = createHash('sha256').update(text).digest();
  const v = Array.from({ length: 1024 }, (_, i) => (h[i % 32]! ^ i) % 17 - 8);
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

function startStubTei(): Promise<void> {
  tei = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/embed') {
        res.writeHead(404).end();
        return;
      }
      const { inputs, truncate, normalize } = JSON.parse(raw) as { inputs: string[]; truncate: boolean; normalize: boolean };
      if (truncate !== true || normalize !== true) {
        res.writeHead(422).end();
        return;
      }
      teiInputs.push(...inputs);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(inputs.map(fakeEmbedding)));
    });
  });
  return new Promise((ok) => tei.listen(0, '127.0.0.1', () => {
    teiUrl = `http://127.0.0.1:${(tei.address() as AddressInfo).port}`;
    ok();
  }));
}

/** Hard-kills the worker AND its children (on Windows, killing `uv run` alone orphans the Python process). */
function killTree(child: ChildProcess): void {
  // A process killed by a signal has exitCode null and signalCode set.
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL'); // negative pid = the whole process group
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err; // already gone
  }
}

function startRuntime(workerId: string): ChildProcess {
  const child = spawn('uv', ['run', '--frozen', '--package', 'aether-agent-runtime', 'aether-runtime'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      CONTROL_PLANE_URL: baseUrl,
      REDIS_HOST: infra.redis.getHost(),
      REDIS_PORT: String(infra.redis.getMappedPort(6379)),
      REDIS_PASSWORD: infra.secrets.redis,
      RUNTIME_SERVICE_TOKEN: t.config.serviceTokens.agentRuntime,
      WORKER_ID: workerId,
      RUNTIME_CONCURRENCY: '2',
      WORKER_HEARTBEAT_SECONDS: '2',
      EVENT_FLUSH_SECONDS: '0.5',
      HEALTH_FILE: resolve(REPO_ROOT, '.aether-data', `${workerId}.healthy`),
      LOG_LEVEL: 'INFO',
      EMBEDDINGS_URL: teiUrl,
      EMBEDDING_MODEL: t.config.EMBEDDING_MODEL,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32', // own process group so the whole tree can be signalled
  });
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', (d: Buffer) => process.env.DEBUG_RUNTIME && process.stderr.write(d));
  workers.push(child);
  return child;
}

async function getRun(id: string) {
  return (await po.agent.get(`/api/v1/runs/${id}`)).body as { id: string; status: string; heartbeatCount: number; workerId: string | null };
}

async function createRun(input: Record<string, unknown>, key: string) {
  const res = await po.agent.post('/api/v1/runs').set('x-csrf-token', po.csrf).set('Idempotency-Key', key).send({ agentKey: 'echo', purpose: 'walking-skeleton', input });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

beforeAll(async () => {
  await startStubTei();
  infra = await startInfra();
  t = await startApp(infra, {
    BACKGROUND_JOBS: 'true',
    OUTBOX_POLL_INTERVAL_MS: '200',
    RUN_HEARTBEAT_INTERVAL_SECONDS: '1',
    RUN_LEASE_SECONDS: '5',
    REAPER_INTERVAL_MS: '1000',
  });
  await t.app.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${(t.app.getHttpServer().address() as AddressInfo).port}`;
  await createOwner(t);
  po = await login(t);
});

afterAll(async () => {
  for (const w of workers) killTree(w);
  await t?.close();
  await infra?.stop();
  await new Promise((ok) => (tei ? tei.close(ok) : ok(undefined)));
});

describe('Python runtime ↔ control plane', () => {
  it('registers itself as a live worker', async () => {
    startRuntime('runtime-a');
    await waitFor(async () => (await t.http.get('/api/v1/health')).body.checks.workers.agent_runtime >= 1, 60_000);
  });

  it('executes an echo run end-to-end: ≥3 heartbeats, ≥5 events, SUCCEEDED', async () => {
    const run = await createRun({ durationSeconds: 4, message: 'hello' }, 'skeleton-1');
    const done = await waitFor(async () => {
      const r = await getRun(run.id);
      return ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(r.status) ? r : undefined;
    }, 60_000);
    expect(done.status).toBe('SUCCEEDED');
    expect(done.heartbeatCount).toBeGreaterThanOrEqual(3);
    const events = (await po.agent.get(`/api/v1/runs/${run.id}/events`)).body.items as Array<{ type: string }>;
    expect(events.length).toBeGreaterThanOrEqual(5);
    expect(new Set(events.map((e) => e.type))).toEqual(new Set(['node', 'message']));
    const full = (await po.agent.get(`/api/v1/runs/${run.id}`)).body;
    expect(full.output).toEqual({ echo: 'hello', steps: 6 });
  });

  it('cancelling a running run stops the agent', async () => {
    const run = await createRun({ durationSeconds: 60 }, 'skeleton-cancel');
    await waitFor(async () => (await getRun(run.id)).status === 'RUNNING', 30_000);
    await po.agent.post(`/api/v1/runs/${run.id}/cancel`).set('x-csrf-token', po.csrf);
    const r = await waitFor(async () => {
      const x = await getRun(run.id);
      return x.status === 'CANCELLED' ? x : undefined;
    }, 15_000);
    expect(r.status).toBe('CANCELLED');
  });

  it('killing the worker mid-run → attempt LOST → new attempt completes on another worker', async () => {
    for (const w of workers) killTree(w);
    const victim = startRuntime('runtime-victim');
    const run = await createRun({ durationSeconds: 20 }, 'skeleton-kill');
    await waitFor(async () => {
      const r = await getRun(run.id);
      return r.status === 'RUNNING' && r.workerId === 'runtime-victim';
    }, 60_000);

    killTree(victim);
    startRuntime('runtime-survivor');

    const attempts = await waitFor(async () => {
      const items = (await po.agent.get(`/api/v1/runs?rootRunId=${run.id}`)).body.items as Array<{ attempt: number; status: string; workerId: string | null }>;
      return items.length === 2 && items[1]!.status === 'SUCCEEDED' ? items : undefined;
    }, 90_000);
    expect(attempts[0]).toMatchObject({ attempt: 1, status: 'LOST', workerId: 'runtime-victim' });
    expect(attempts[1]).toMatchObject({ attempt: 2, status: 'SUCCEEDED', workerId: 'runtime-survivor' });
  });

  it('indexes an active memory document: outbox → BullMQ → Python indexer → TEI → /memory/chunks (M2c)', async () => {
    const owner = (await infra.ownerPool.query('SELECT id FROM users LIMIT 1')).rows[0].id as string;
    const project = await t.app.get(ProjectsService).create({ key: 'IDX', name: 'Indexing' }, { type: 'human', userId: owner });
    const body = '# Conventions\n\nBranches are named feature/AE-n-slug.\n\n## Commits\n\nConventional commits, imperative mood.';
    const doc = await t.app.get(MemoryService).createDocument(
      { scope: 'project', projectId: project.id, kind: 'convention', title: 'Conventions', bodyMd: body, source: { type: 'test' } },
      { type: 'human', userId: owner },
    );
    const indexed = await waitFor(async () => {
      const { rows } = await infra.ownerPool.query('SELECT indexed_sha256 FROM memory_documents WHERE id = $1', [doc.id]);
      return rows[0]?.indexed_sha256 === doc.contentSha256 ? rows[0] : undefined;
    }, 60_000);
    expect(indexed.indexed_sha256).toBe(doc.contentSha256);
    const { rows: chunks } = await infra.ownerPool.query(
      `SELECT ordinal, content, scope, project_id, embedding_model, vector_dims(embedding) AS dims FROM memory_chunks WHERE document_id = $1 ORDER BY ordinal`,
      [doc.id],
    );
    expect(chunks.map((c) => c.content.split('\n')[0])).toEqual(['Conventions', 'Conventions / Commits']);
    expect(chunks.every((c) => c.scope === 'project' && c.project_id === project.id && c.embedding_model === t.config.EMBEDDING_MODEL && c.dims === 1024)).toBe(true);
    // The runtime sent the chunk text itself (no query prefix) to the embedding server.
    expect(teiInputs).toEqual(expect.arrayContaining(chunks.map((c) => c.content)));
  });
});
