#!/usr/bin/env node
/**
 * M1 walking-skeleton smoke test against the running compose stack (`make up` first).
 *
 *   AETHER_OWNER_EMAIL=... AETHER_OWNER_PASSWORD=... [AETHER_OWNER_TOTP=123456] node scripts/e2e-smoke.mjs [--skip-kill]
 *
 * Checks: health · login · echo run SUCCEEDED with ≥3 heartbeats and ≥5 events · one trace spanning control plane and
 * agent runtime in Jaeger · worker killed mid-run → attempt LOST → new attempt SUCCEEDED.
 * Every check prints what it observed; nothing is assumed.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const API = process.env.AETHER_URL ?? 'http://127.0.0.1:3000';
const JAEGER = process.env.JAEGER_URL ?? 'http://127.0.0.1:16686';
const COMPOSE = ['compose', '-f', 'infra/compose/docker-compose.yml'];
const skipKill = process.argv.includes('--skip-kill');

let cookie = '';
let csrf = '';
let failures = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(name, ok, observed) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (${observed})`);
  if (!ok) failures++;
  return ok;
}

async function api(method, path, body, headers = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', cookie, ...(method !== 'GET' ? { 'x-csrf-token': csrf } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

async function until(fn, timeoutMs, intervalMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) return undefined;
    await sleep(intervalMs);
  }
}

async function createRun(input) {
  const res = await api('POST', '/api/v1/runs', { agentKey: 'echo', purpose: 'm1-smoke', input }, { 'idempotency-key': randomUUID() });
  if (res.status !== 201) throw new Error(`create run: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

const terminal = (s) => ['SUCCEEDED', 'FAILED', 'CANCELLED', 'LOST'].includes(s);

async function main() {
  const { AETHER_OWNER_EMAIL: email, AETHER_OWNER_PASSWORD: password, AETHER_OWNER_TOTP: totpCode } = process.env;
  if (!email || !password) throw new Error('set AETHER_OWNER_EMAIL and AETHER_OWNER_PASSWORD (create the owner with `make owner`)');

  const health = await until(async () => {
    const h = await api('GET', '/api/v1/health').catch(() => null);
    return h?.body?.status === 'ok' ? h : undefined;
  }, 120_000, 2000);
  check('stack healthy (db, redis, ≥1 runtime, ≥1 executor)', !!health, JSON.stringify(health?.body?.checks ?? 'no answer'));

  const login = await api('POST', '/api/v1/auth/login', { email, password, ...(totpCode ? { totpCode } : {}) });
  if (!check('owner login', login.status === 200, `HTTP ${login.status}`)) return;
  cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  csrf = login.body.csrfToken;

  const noCsrf = await fetch(`${API}/api/v1/runs`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: '{}' });
  check('mutation without CSRF token rejected', noCsrf.status === 403, `HTTP ${noCsrf.status}`);

  // Walking skeleton.
  const run = await createRun({ durationSeconds: 8, message: 'smoke' });
  const done = await until(async () => {
    const r = (await api('GET', `/api/v1/runs/${run.id}`)).body;
    return terminal(r.status) ? r : undefined;
  }, 120_000);
  check('echo run SUCCEEDED', done?.status === 'SUCCEEDED', `status=${done?.status}`);
  check('≥3 heartbeats', (done?.heartbeatCount ?? 0) >= 3, `heartbeats=${done?.heartbeatCount}`);
  const events = (await api('GET', `/api/v1/runs/${run.id}/events`)).body.items;
  check('≥5 run events visible via GET /runs/{id}/events', events.length >= 5, `events=${events.length}`);

  const traceId = done?.traceparent?.split('-')[1];
  const services = await until(async () => {
    // Jaeger v2 query API (OTLP JSON).
    const res = await fetch(`${JAEGER}/api/v3/traces/${traceId}`).catch(() => null);
    if (!res?.ok) return undefined;
    const resourceSpans = (await res.json()).result?.resourceSpans ?? [];
    const names = new Set(
      resourceSpans.map((rs) => rs.resource?.attributes?.find((a) => a.key === 'service.name')?.value?.stringValue),
    );
    return names.has('aether-control-plane') && names.has('aether-agent-runtime') ? [...names] : undefined;
  }, 30_000, 2000);
  check('one trace spans control plane and agent runtime (Jaeger)', !!services, `trace=${traceId} services=${services ?? 'incomplete'}`);

  if (skipKill) return;
  // Crash recovery: kill the runtime mid-run, bring it back, expect LOST → new attempt → SUCCEEDED.
  const victim = await createRun({ durationSeconds: 30 });
  const running = await until(async () => (await api('GET', `/api/v1/runs/${victim.id}`)).body.status === 'RUNNING', 60_000);
  if (!check('second run reached RUNNING', !!running, '')) return;
  execFileSync('docker', [...COMPOSE, 'kill', 'agent-runtime'], { stdio: 'inherit' });
  execFileSync('docker', [...COMPOSE, 'start', 'agent-runtime'], { stdio: 'inherit' });
  const attempts = await until(async () => {
    const items = (await api('GET', `/api/v1/runs?rootRunId=${victim.id}`)).body.items;
    return items.some((a) => a.status === 'SUCCEEDED') ? items : undefined;
  }, 240_000, 2000);
  check(
    'killed worker → LOST → new attempt SUCCEEDED',
    !!attempts && attempts[0].status === 'LOST' && attempts.length >= 2,
    attempts ? attempts.map((a) => `#${a.attempt}:${a.status}`).join(' ') : 'timed out',
  );
}

main()
  .catch((err) => {
    console.error(`ERROR ${err.message}`);
    failures++;
  })
  .finally(() => {
    console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
    process.exitCode = failures ? 1 : 0;
  });
