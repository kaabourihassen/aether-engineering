import { createHmac, randomUUID } from 'node:crypto';
import { canonicalJson, type ScannerRunRecord, type TestRunRecord } from '@aether/contracts';
import type { Actor } from '../../src/audit/audit-hash.js';
import { DB, type Db } from '../../src/database/database.module.js';
import { ProjectsService } from '../../src/projects/projects.service.js';
import { RepositoriesService } from '../../src/repositories/repositories.service.js';
import { RunsService } from '../../src/runs/runs.service.js';
import { TasksService } from '../../src/tasks/tasks.service.js';
import { bearer, createOwner, type Infra, OWNER, startApp, startInfra, type TestApp } from './harness.js';

let infra: Infra;
let t: TestApp;
let po: Actor;
let seq = 0;
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await infra.ownerPool.query(text, params)).rows as T[];

const PROFILE = { sandboxImage: 'node', install: { argv: ['npm', 'ci'] }, suites: { unit: { argv: ['npm', 'test'] } } };
const HEAD = 'a'.repeat(40);

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
  po = { type: 'human', userId: (await q<{ id: string }>('SELECT id FROM users WHERE email = $1', [OWNER.email]))[0]!.id };
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

/** A task with a READY workspace (as the executor would report it) and one run of that task. */
async function seeded(): Promise<{ workspaceId: string; runId: string; projectId: string; taskId: string }> {
  const projects = t.app.get(ProjectsService);
  const key = `EV${++seq}`;
  const projectId = (await projects.create({ key, name: `Evidence ${seq}` }, po)).id;
  const repo = await t.app.get(RepositoriesService).connect(projectId, {
    fullName: `acme/ev${seq}`, defaultBranch: 'main', enabled: true,
    cloneUrl: 'file:///var/lib/aether/sources/hello-node.git', executionProfile: PROFILE,
  }, po);
  const task = await t.app.get(TasksService).create(projectId, {
    kind: 'task', title: 'Build it', requiredRole: 'backend', repositoryId: repo.id, criteria: [{ ref: 'AC1', text: 'works' }],
  }, po);
  const workspaceId = randomUUID();
  // State set directly: this suite is about evidence, not about how workspaces get provisioned.
  await q(
    `INSERT INTO workspaces (id, task_id, repository_id, mode, branch, base_sha, head_sha, host_path, sandbox_image, status)
     VALUES ($1, $2, $3, 'write', $4, $5, $5, $6, 'node', 'READY')`,
    [workspaceId, task.id, repo.id, `aether/${key.toLowerCase()}-1`, HEAD, `/var/lib/aether/workspaces/${workspaceId}`],
  );
  const run = await t.app.get<Db>(DB).transaction((tx) => t.app.get(RunsService).createForWorkflow(tx, {
    agentKey: 'echo', purpose: 'test', input: {}, projectId, taskId: task.id, idempotencyKey: `evidence:${seq}`,
  }, { type: 'system', component: 'test' }));
  return { workspaceId, runId: run!.id, projectId, taskId: task.id };
}

function record(workspaceId: string, runId: string, over: Partial<TestRunRecord> = {}): TestRunRecord {
  const unsigned = {
    id: randomUUID(), workspaceId, runId, headSha: HEAD, suite: 'unit', argv: ['npm', 'test'],
    sandboxImage: 'aether/sandbox-node:0.1.0', startedAt: '2026-12-22T10:11:12.345Z', durationMs: 1234, exitCode: 0,
    timedOut: false, dirty: false, scriptsChanged: false, freshInstall: true,
    artifacts: {
      // Review I2: stored in an earlier month than the run (content-addressed reuse); the record's path is kept.
      stdout: { sha256: 'b'.repeat(64), sizeBytes: 120, storagePath: `artifacts/2026/12/${'b'.repeat(64)}` },
      stderr: { sha256: 'c'.repeat(64), sizeBytes: 0, storagePath: `artifacts/2026/11/${'c'.repeat(64)}` },
    },
    ...over,
  };
  delete (unsigned as Partial<TestRunRecord>).executorSignature;
  return { ...unsigned, executorSignature: sign(unsigned) } as TestRunRecord;
}

const sign = (r: object) => createHmac('sha256', Buffer.from(t.config.evidenceSigningKey, 'utf8')).update(canonicalJson(r)).digest('hex');
const postRun = (body: object, token = t.config.serviceTokens.executor) =>
  t.http.post('/internal/v1/evidence/test-runs').set(bearer(token)).send(body);

describe('POST /internal/v1/evidence/test-runs (doc 11 §8, TH6)', () => {
  it('records a signed test run with its two artifacts', async () => {
    const s = await seeded();
    const r = record(s.workspaceId, s.runId);
    const res = await postRun(r);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toEqual({ id: r.id });
    const [row] = await q<Record<string, unknown>>('SELECT * FROM test_runs WHERE id = $1', [r.id]);
    expect(row).toMatchObject({
      workspace_id: s.workspaceId, run_id: s.runId, head_sha: HEAD, suite: 'unit', argv: ['npm', 'test'], exit_code: 0,
      duration_ms: 1234, timed_out: false, dirty: false, scripts_changed: false, fresh_install: true, executor_signature: r.executorSignature,
      sandbox_image: 'aether/sandbox-node:0.1.0',
    });
    expect(row!.record).toEqual(r);
    const artifacts = await q<Record<string, unknown>>(
      'SELECT a.* FROM artifacts a JOIN test_runs tr ON a.id IN (tr.stdout_artifact_id, tr.stderr_artifact_id) WHERE tr.id = $1 ORDER BY a.kind',
      [r.id]);
    expect(artifacts).toEqual([
      expect.objectContaining({ kind: 'stderr', sha256: 'c'.repeat(64), size_bytes: '0', storage_path: `artifacts/2026/11/${'c'.repeat(64)}`, redacted: true, project_id: s.projectId, run_id: s.runId, media_type: 'text/plain' }),
      expect.objectContaining({ kind: 'stdout', sha256: 'b'.repeat(64), size_bytes: '120', storage_path: `artifacts/2026/12/${'b'.repeat(64)}`, redacted: true }),
    ]);
    const audit = await q<{ action: string }>(`SELECT action FROM audit.events WHERE subject_id = $1`, [r.id]);
    expect(audit.map((a) => a.action)).toEqual(['evidence.test_run_recorded']);
  });

  it('is idempotent on replay, and refuses the same id with another signature', async () => {
    const s = await seeded();
    const r = record(s.workspaceId, s.runId);
    expect((await postRun(r)).status).toBe(201);
    const again = await postRun(r);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ id: r.id });
    const other = record(s.workspaceId, s.runId, { id: r.id, exitCode: 1 });
    expect((await postRun(other)).status).toBe(409);
    expect(await q('SELECT id FROM test_runs WHERE id = $1', [r.id])).toHaveLength(1);
  });

  it('refuses a record with any changed field: 401 EVIDENCE_SIGNATURE_INVALID', async () => {
    const s = await seeded();
    const r = record(s.workspaceId, s.runId);
    const res = await postRun({ ...r, exitCode: 1 });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('EVIDENCE_SIGNATURE_INVALID');
    expect(await q('SELECT id FROM test_runs WHERE id = $1', [r.id])).toHaveLength(0);
  });

  it('refuses a run of another task, and an unknown workspace or run: 403', async () => {
    const a = await seeded();
    const b = await seeded();
    expect((await postRun(record(a.workspaceId, b.runId))).status).toBe(403);
    expect((await postRun(record(randomUUID(), a.runId))).status).toBe(403);
    expect((await postRun(record(a.workspaceId, randomUUID()))).status).toBe(403);
  });

  it('takes only the executor service token', async () => {
    const s = await seeded();
    const r = record(s.workspaceId, s.runId);
    expect([401, 403]).toContain((await postRun(r, t.config.serviceTokens.agentRuntime)).status);
    expect((await t.http.post('/internal/v1/evidence/test-runs').send(r)).status).toBe(401);
    expect(await q('SELECT id FROM test_runs WHERE id = $1', [r.id])).toHaveLength(0);
  });

  it('stores a dirty record, flagged', async () => {
    const s = await seeded();
    const r = record(s.workspaceId, s.runId, { dirty: true, scriptsChanged: true, freshInstall: false });
    expect((await postRun(r)).status).toBe(201);
    const [row] = await q<{ dirty: boolean; scripts_changed: boolean; fresh_install: boolean }>(
      'SELECT dirty, scripts_changed, fresh_install FROM test_runs WHERE id = $1', [r.id]);
    expect(row).toEqual({ dirty: true, scripts_changed: true, fresh_install: false });
  });

  it('refuses a body that is not a TestRunRecord', async () => {
    expect((await postRun({ id: randomUUID() })).status).toBe(422);
  });
});

function scannerRecord(workspaceId: string, runId: string, over: Partial<ScannerRunRecord> = {}): ScannerRunRecord {
  const unsigned = {
    id: randomUUID(), workspaceId, runId, headSha: HEAD, scanner: 'semgrep', version: '1.190.0', startedAt: '2026-12-22T10:11:12.345Z',
    durationMs: 900, exitCode: 0, status: 'ok',
    findings: [{ ruleId: 'aether.js-command-injection', severity: 'HIGH', title: 'A shell command is built from input', file: 'src/middleware/auth.ts', line: 8, cwe: 'CWE-78' }],
    artifacts: { report: { sha256: 'd'.repeat(64), sizeBytes: 2048, storagePath: `artifacts/2026/12/${'d'.repeat(64)}` } },
    ...over,
  };
  delete (unsigned as Partial<ScannerRunRecord>).executorSignature;
  return { ...unsigned, executorSignature: sign(unsigned) } as ScannerRunRecord;
}
const postScan = (body: object, token = t.config.serviceTokens.executor) =>
  t.http.post('/internal/v1/evidence/scanner-runs').set(bearer(token)).send(body);

describe('POST /internal/v1/evidence/scanner-runs (M5c IN-102)', () => {
  it('records a signed scanner run with its findings and report artifact', async () => {
    const s = await seeded();
    const r = scannerRecord(s.workspaceId, s.runId);
    const res = await postScan(r);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toEqual({ id: r.id });
    const [row] = await q<Record<string, unknown>>('SELECT * FROM scanner_runs WHERE id = $1', [r.id]);
    expect(row).toMatchObject({
      workspace_id: s.workspaceId, run_id: s.runId, head_sha: HEAD, scanner: 'semgrep', version: '1.190.0', exit_code: 0, status: 'ok',
      findings: r.findings, executor_signature: r.executorSignature, record: r,
    });
    const [artifact] = await q<Record<string, unknown>>('SELECT a.* FROM artifacts a JOIN scanner_runs s ON a.id = s.report_artifact_id WHERE s.id = $1', [r.id]);
    expect(artifact).toMatchObject({ kind: 'scanner_report', sha256: 'd'.repeat(64), media_type: 'application/json', redacted: true, run_id: s.runId });
    const audit = await q<{ action: string }>('SELECT action FROM audit.events WHERE subject_id = $1', [r.id]);
    expect(audit.map((a) => a.action)).toEqual(['evidence.scanner_run_recorded']);
  });

  it('is idempotent on replay; a changed field is 401; another task\'s run is 403; only the executor posts', async () => {
    const s = await seeded();
    const r = scannerRecord(s.workspaceId, s.runId, { scanner: 'osv-scanner', status: 'unavailable', findings: [], exitCode: undefined });
    expect((await postScan(r)).status).toBe(201);
    expect((await postScan(r)).status).toBe(200);
    expect((await postScan({ ...r, status: 'ok' })).status).toBe(401);
    const other = await seeded();
    expect((await postScan(scannerRecord(s.workspaceId, other.runId))).status).toBe(403);
    expect([401, 403]).toContain((await postScan(scannerRecord(s.workspaceId, s.runId), t.config.serviceTokens.agentRuntime)).status);
    expect(await q('SELECT id FROM scanner_runs WHERE workspace_id = $1', [s.workspaceId])).toHaveLength(1);
  });
});
