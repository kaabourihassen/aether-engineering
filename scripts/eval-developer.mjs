#!/usr/bin/env node
/**
 * Run one developer eval item against a live compose stack (M3 AC 7):
 *
 *   node scripts/eval-developer.mjs --item agents/evals/backend-developer/nest-farewell --project aether-m3e \
 *     [--api http://127.0.0.1:3320] [--data-volume aether-m3e-data] [--timeout-min 30]
 *   node scripts/eval-developer.mjs --item <dir> --check     # validate the item's files only
 *
 * With E2E_EMAIL / E2E_PASSWORD of an owner, it seeds the item's fixture, creates a project, the repository (the
 * item's execution profile) and the task through the API, moves the task CREATED → PLANNING by SQL (the documented
 * stand-in until the planning flow creates tasks itself) and READY through the API, then waits for the developer run
 * to end the task IMPLEMENTATION_COMPLETE or BLOCKED. It grades the finished worktree in a `--network none` sandbox
 * container: a copy of the worktree plus the hidden grader files, then the grader command. It prints one JSON line
 * {item, agent, taskStatus, graderPassed, steps, costUsd, durationMs, runId} and exits 0 only when graderPassed.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { parse: parseYaml } = createRequire(new URL('../apps/control-plane/package.json', import.meta.url))('yaml');

const { values } = parseArgs({
  options: {
    item: { type: 'string' },
    project: { type: 'string' },
    api: { type: 'string', default: 'http://127.0.0.1:3320' },
    'data-volume': { type: 'string' },
    'timeout-min': { type: 'string', default: '30' },
    check: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
});
if (values.help || !values.item) {
  console.error('Usage: node scripts/eval-developer.mjs --item <dir> (--check | --project <compose project>) [--api URL] [--data-volume NAME] [--timeout-min N]');
  process.exit(values.help ? 0 : 2);
}

const itemDir = resolve(values.item);
const item = loadItem(itemDir);
if (values.check) {
  console.log(`ok ${item.id}: fixture ${item.fixture}, ${item.grader.files.length} grader file(s), ${item.solutionSteps} solution step(s)`);
  process.exit(0);
}
if (!values.project) {
  console.error('--project is required (the compose project of the live stack)');
  process.exit(2);
}
const { E2E_EMAIL: email, E2E_PASSWORD: password } = process.env;
if (!email || !password) {
  console.error('E2E_EMAIL and E2E_PASSWORD (an owner of the stack) are required');
  process.exit(2);
}

const API = values.api;
const COMPOSE = ['compose', '-f', 'infra/compose/docker-compose.yml', '-p', values.project];
const dataVolume = values['data-volume'] ?? process.env.AETHER_DATA_VOLUME ?? `${values.project}-data`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (args, opts = {}) => execFileSync('docker', args, { encoding: 'utf8', ...opts }).trim();
const sql = (q) => docker([...COMPOSE, 'exec', '-T', 'postgres', 'psql', '-U', 'aether_owner', '-d', 'aether', '-tAc', q]);
const log = (s) => console.error(`[eval] ${s}`);

const started = Date.now();
const source = `eval-${basename(itemDir)}`;
log(`seeding ${item.fixture} as ${source}`);
execFileSync(process.execPath, ['scripts/seed-source-repo.mjs', item.fixture, source, '--project', values.project], { stdio: ['ignore', 'ignore', 'inherit'] });

const login = await fetch(`${API}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
if (login.status !== 200) throw new Error(`login: HTTP ${login.status}`);
const { csrfToken: csrf } = await login.json();
const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
async function api(method, path, body, headers = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', cookie, ...(method !== 'GET' ? { 'x-csrf-token': csrf } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const must = (r, status, what) => {
  if (r.status !== status) throw new Error(`${what}: HTTP ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};

const key = `EV${Date.now() % 100000}`;
const project = must(await api('POST', '/api/v1/projects', { key, name: `Eval ${item.id}` }), 201, 'project');
const repo = must(await api('POST', `/api/v1/projects/${project.id}/repositories`, {
  fullName: `aether/${source}`, defaultBranch: 'main', enabled: true, cloneUrl: `file:///var/lib/aether/sources/${source}.git`,
  executionProfile: item.executionProfile,
}), 201, 'repository');
const task = must(await api('POST', `/api/v1/projects/${project.id}/tasks`, {
  kind: 'task', title: item.task.title, description: item.task.description, requiredRole: item.task.requiredRole,
  repositoryId: repo.id, criteria: item.task.criteria,
}, { 'idempotency-key': randomUUID() }), 201, 'task');
const version = sql(`UPDATE tasks SET status='PLANNING', version=version+1 WHERE id='${task.id}' AND status='CREATED' RETURNING version`).split('\n')[0];
must(await api('POST', `/api/v1/tasks/${task.id}/transitions`, { to: 'READY' }, { 'if-match': `"${version}"` }), 200, 'READY');
log(`task ${task.key} READY; waiting for the developer run (up to ${values['timeout-min']} min)`);

const deadline = Date.now() + Number(values['timeout-min']) * 60_000;
let detail;
for (;;) {
  detail = must(await api('GET', `/api/v1/tasks/${task.id}`), 200, 'task detail');
  if (['IMPLEMENTATION_COMPLETE', 'BLOCKED'].includes(detail.task.status)) break;
  if (Date.now() > deadline) break;
  await sleep(5000);
}
const taskStatus = detail.task.status;
const [runRow = ''] = sql(
  `SELECT id || '|' || coalesce(last_step::text, '0') || '|' || cost_usd || '|' || status || '|' || coalesce(error->>'code', '') FROM agent_runs WHERE task_id = '${task.id}' AND purpose = 'implementation' ORDER BY queued_at DESC LIMIT 1`,
).split('\n');
const [runId = null, steps = '0', costUsd = '0', runStatus = '', runError = ''] = runRow.split('|');
log(`task ${taskStatus}; run ${runId} ${runStatus} ${runError}`);

let graderPassed = false;
const workspaceId = detail.workspace?.id;
if (taskStatus === 'IMPLEMENTATION_COMPLETE' && workspaceId) {
  const image = 'aether/sandbox-node:0.1.0';
  const copyGrader = item.grader.files.map((f) => `cp /grader/${basename(f)} /tmp/w/${item.grader.into}`).join(' && ');
  const script = `set -e; cp -R /var/lib/aether/workspaces/${workspaceId}/. /tmp/w; ${copyGrader}; cd /tmp/w; ${item.grader.command.map((a) => `'${a}'`).join(' ')}`;
  try {
    const out = docker([
      'run', '--rm', '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
      '-v', `${dataVolume}:/var/lib/aether:ro`, '-v', `${join(itemDir, 'grader')}:/grader:ro`,
      '--entrypoint', 'sh', image, '-c', script,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    graderPassed = true;
    log(out.split('\n').filter((l) => /^ℹ (pass|fail)/.test(l)).join(', '));
  } catch (e) {
    log(`grader failed:\n${String(e.stdout ?? '').split('\n').slice(-30).join('\n')}`);
  }
}

console.log(JSON.stringify({
  item: item.id, agent: item.agent, taskStatus, graderPassed, steps: Number(steps), costUsd: Number(costUsd),
  durationMs: Date.now() - started, runId,
}));
process.exit(graderPassed ? 0 : 1);

function loadItem(dir) {
  const fail = (m) => { console.error(`invalid eval item ${dir}: ${m}`); process.exit(2); };
  if (!existsSync(join(dir, 'item.yaml'))) fail('no item.yaml');
  const it = parseYaml(readFileSync(join(dir, 'item.yaml'), 'utf8'));
  for (const k of ['id', 'agent', 'fixture', 'executionProfile', 'task', 'grader']) if (!it?.[k]) fail(`missing ${k}`);
  if (!existsSync(join(resolve(it.fixture), 'package.json')) || !statSync(resolve(it.fixture)).isDirectory()) fail(`fixture ${it.fixture} not found`);
  for (const f of it.grader.files ?? []) if (!existsSync(join(dir, f))) fail(`grader file ${f} not found`);
  if (!Array.isArray(it.grader.command) || !it.grader.into) fail('grader needs command and into');
  if (!it.task.title || !Array.isArray(it.task.criteria) || it.task.criteria.length === 0) fail('task needs a title and criteria');
  let solutionSteps = 0;
  if (it.solution) {
    const sol = JSON.parse(readFileSync(join(dir, it.solution), 'utf8'));
    if (!Array.isArray(sol.steps) || sol.steps.length === 0) fail('solution.json needs steps');
    solutionSteps = sol.steps.length;
  }
  return { ...it, solutionSteps };
}
