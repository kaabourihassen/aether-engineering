/** Run live view (IN-40): GET /api/v1/stream/runs/{id} over SSE, resumable with Last-Event-ID. */
import type { AddressInfo } from 'node:net';
import { newId } from '../../src/common/ids.js';
import { bearer, createOwner, type Infra, login, OWNER, startApp, startInfra, type TestApp, usage } from './harness.js';
import { readSse, type SseEvent } from './sse.js';

let infra: Infra;
let t: TestApp;
let base: string;
let cookie: string;
let po: Awaited<ReturnType<typeof login>>;
let seq = 0;

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra, { STREAM_POLL_MS: '100' });
  await t.app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(t.app.getHttpServer().address() as AddressInfo).port}`;
  await createOwner(t);
  po = await login(t);
  const res = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: OWNER.email, password: OWNER.password }) });
  cookie = res.headers.get('set-cookie')!.split(';')[0]!;
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

async function claimedRun() {
  const res = await po.agent.post('/api/v1/runs').set('x-csrf-token', po.csrf).set('Idempotency-Key', `s-${++seq}`).send({ agentKey: 'echo', purpose: 'stream', input: {} });
  const c = await t.http.post(`/internal/v1/runs/${res.body.id}/claim`).set(bearer(t.config.serviceTokens.agentRuntime)).send({ workerId: 'w', runtimeVersion: '0.1.0' });
  return { id: res.body.id as string, token: c.body.capabilityToken as string };
}
const message = (step: number, text: string) => ({ eventId: newId(), at: new Date().toISOString(), step, type: 'message', role: 'assistant', text });
const post = (run: { id: string; token: string }, events: object[]) => t.http.post(`/internal/v1/runs/${run.id}/events`).set(bearer(run.token)).send({ events });
const stream = (runId: string, headers: Record<string, string> = {}) =>
  fetch(`${base}/api/v1/stream/runs/${runId}`, { headers: { cookie, accept: 'text/event-stream', ...headers } });
const data = (e: SseEvent) => JSON.parse(e.data) as Record<string, unknown>;

describe('run live stream (IN-40)', () => {
  it('streams events in order, then status changes, then ends', async () => {
    const run = await claimedRun();
    await post(run, [message(1, 'a'), message(2, 'b'), message(3, 'c')]);
    const res = await stream(run.id);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    const reading = readSse(res, () => false); // read until the server closes the stream
    await new Promise((r) => setTimeout(r, 300));
    await t.http.post(`/internal/v1/runs/${run.id}/complete`).set(bearer(run.token))
      .send({ schemaVersion: '1', status: 'succeeded', output: { echo: 'ok' }, outputSchema: 'outputs/EchoOutput@1', handoffs: [], escalations: [], usage: usage(10) });
    const { events, closed } = await reading;
    const kinds = events.map((e) => (e.event === 'run.status' ? `status:${data(e).status as string}` : e.event));
    expect(kinds[0]).toBe('status:RUNNING');
    expect(kinds.filter((k) => k === 'run.event')).toHaveLength(3);
    expect(kinds.at(-2)).toBe('status:SUCCEEDED');
    expect(kinds.at(-1)).toBe('run.end');
    const seqs = events.filter((e) => e.event === 'run.event').map((e) => Number(e.id));
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(events.filter((e) => e.event === 'run.event').map((e) => (data(e).payload as { text: string }).text)).toEqual(['a', 'b', 'c']);
    expect(closed).toBe(true);
  });

  it('resumes after Last-Event-ID without duplicates', async () => {
    const run = await claimedRun();
    await post(run, [message(1, 'a'), message(2, 'b'), message(3, 'c')]);
    const first = await readSse(await stream(run.id), (ev) => ev.filter((e) => e.event === 'run.event').length === 3);
    const second = first.events.filter((e) => e.event === 'run.event')[1]!;
    const again = await readSse(await stream(run.id, { 'last-event-id': second.id! }), (ev) => ev.some((e) => e.event === 'run.event'), 2000);
    expect(again.events.filter((e) => e.event === 'run.event').map((e) => (data(e).payload as { text: string }).text)).toEqual(['c']);
  });

  it('resumes after ?after=<seq> (a new EventSource cannot send Last-Event-ID)', async () => {
    const run = await claimedRun();
    await post(run, [message(1, 'a'), message(2, 'b'), message(3, 'c')]);
    const first = await readSse(await stream(run.id), (ev) => ev.filter((e) => e.event === 'run.event').length >= 3, 2000);
    const second = first.events.filter((e) => e.event === 'run.event')[1]!;
    const res = await fetch(`${base}/api/v1/stream/runs/${run.id}?after=${second.id!}`, { headers: { cookie, accept: 'text/event-stream' } });
    const again = await readSse(res, (ev) => ev.some((e) => e.event === 'run.event'), 2000);
    expect(again.events.filter((e) => e.event === 'run.event').map((e) => (data(e).payload as { text: string }).text)).toEqual(['c']);
  });

  it('requires a session and hides unknown runs', async () => {
    const run = await claimedRun();
    expect((await fetch(`${base}/api/v1/stream/runs/${run.id}`)).status).toBe(401);
    const missing = await stream(newId());
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type')).toMatch(/problem\+json/);
  });
});
