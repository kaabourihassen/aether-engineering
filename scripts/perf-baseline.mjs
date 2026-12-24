#!/usr/bin/env node
// M7e (M7 scope "performance baseline"): measures a live stack with the echo agent (no LLM, no subscription use).
//   AETHER_OWNER_EMAIL=... AETHER_OWNER_PASSWORD=... [AETHER_URL=http://127.0.0.1:3000] \
//     node scripts/perf-baseline.mjs [--out figures.json] [--baseline docs/testing/performance-baseline.json]
// Figures (milliseconds):
//   - p50/p95/max of four read routes, 200 sequential calls each;
//   - echo run turnaround (create → SUCCEEDED, durationSeconds 0), 20 runs one after another;
//   - 20 echo runs submitted at once, until the last one SUCCEEDED.
// Each figure is compared with its ceiling in the baseline file (10× the p95 first measured in CI): a regression of
// that order fails, ordinary runner noise does not.
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function summarize(samples) {
  if (!samples.length) throw new Error('no samples');
  const s = [...samples].sort((a, b) => a - b);
  const rank = (q) => s[Math.min(s.length, Math.max(1, Math.ceil(q * s.length))) - 1];
  return { n: s.length, p50: rank(0.5), p95: rank(0.95), max: s[s.length - 1] };
}

export function compare(measured, baseline) {
  const problems = [];
  for (const [name, ceiling] of Object.entries(baseline?.ceilings ?? {})) {
    const m = measured[name];
    if (!m) problems.push(`${name}: not measured`);
    else if (m.p95 > ceiling.p95) problems.push(`${name} p95 ${m.p95} ms > ceiling ${ceiling.p95} ms`);
  }
  return problems;
}

const API = process.env.AETHER_URL ?? 'http://127.0.0.1:3000';
let cookie = '';
let csrf = '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (ms) => Math.round(ms * 10) / 10;

async function api(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', cookie, ...(method !== 'GET' ? { 'x-csrf-token': csrf, 'idempotency-key': randomUUID() } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

async function timed(fn) {
  const t = performance.now();
  await fn();
  return round(performance.now() - t);
}

async function echoRun() {
  const res = await api('POST', '/api/v1/runs', { agentKey: 'echo', purpose: 'perf-baseline', input: { durationSeconds: 0, message: 'perf' } });
  if (res.status !== 201) throw new Error(`create run: HTTP ${res.status} ${JSON.stringify(res.body)}`);
  for (const deadline = Date.now() + 120_000; Date.now() < deadline; await sleep(20)) {
    const r = (await api('GET', `/api/v1/runs/${res.body.id}`)).body;
    if (r.status === 'SUCCEEDED') return r;
    if (['FAILED', 'CANCELLED', 'LOST', 'NEEDS_HUMAN'].includes(r.status)) throw new Error(`echo run ${r.id} ended ${r.status}`);
  }
  throw new Error(`echo run ${res.body.id} did not finish within 120 s`);
}

async function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const { AETHER_OWNER_EMAIL: email, AETHER_OWNER_PASSWORD: password } = process.env;
  if (!email || !password) throw new Error('set AETHER_OWNER_EMAIL and AETHER_OWNER_PASSWORD');
  const login = await api('POST', '/api/v1/auth/login', { email, password });
  if (login.status !== 200) throw new Error(`login: HTTP ${login.status}`);
  cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  csrf = login.body.csrfToken;

  // Warm up (connection pools, JIT), then measure.
  const warm = await echoRun();
  for (let i = 0; i < 20; i++) await api('GET', '/api/v1/health');

  const figures = {};
  for (const path of ['/api/v1/health', '/api/v1/projects', `/api/v1/runs/${warm.id}`, '/api/v1/audit-events']) {
    const samples = [];
    for (let i = 0; i < 200; i++) {
      samples.push(await timed(async () => {
        const r = await api('GET', path);
        if (r.status !== 200) throw new Error(`GET ${path}: HTTP ${r.status}`);
      }));
    }
    figures[`GET ${path.replace(warm.id, '{id}')}`] = summarize(samples);
  }
  const turnaround = [];
  for (let i = 0; i < 20; i++) turnaround.push(await timed(echoRun));
  figures['echo run turnaround'] = summarize(turnaround);
  figures['20 echo runs at once'] = summarize([await timed(() => Promise.all(Array.from({ length: 20 }, echoRun)))]);

  const baselinePath = arg('--baseline') ?? 'docs/testing/performance-baseline.json';
  const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : undefined;
  const problems = compare(figures, baseline);
  if (arg('--out')) writeFileSync(arg('--out'), JSON.stringify({ measuredAt: new Date().toISOString(), figures }, null, 2) + '\n');
  const lines = ['### Performance baseline (ms)', '', '| Figure | n | p50 | p95 | max | ceiling (p95) |', '|---|---|---|---|---|---|',
    ...Object.entries(figures).map(([k, f]) => `| ${k} | ${f.n} | ${f.p50} | ${f.p95} | ${f.max} | ${baseline?.ceilings?.[k]?.p95 ?? '—'} |`),
    '', ...(problems.length ? ['**Over the ceiling:**', ...problems.map((p) => `- ${p}`)] : ['Every figure is under its ceiling.']), ''];
  console.log(lines.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  process.exitCode = problems.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; });
}
