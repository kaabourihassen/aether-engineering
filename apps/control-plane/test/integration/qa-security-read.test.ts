import { randomUUID } from 'node:crypto';
import { login } from './harness.js';
import { H, usePrHarness } from './pr-harness.js';
import { qaPassed } from './quality-sim.js';

/** M6b (IN-117): QA reports with their bug reports, test runs with their artifacts, a project's security findings. */
const h = usePrHarness();
const { q } = h;
let po: Awaited<ReturnType<typeof login>>;
const get = async (path: string, status = 200) => {
  po ??= await login(h.t);
  const res = await po.agent.get(path);
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
};
/** An older FAILED QA report of the task's PR with one bug report. */
async function failedReport(f: Awaited<ReturnType<typeof qaPassed>>) {
  const id = randomUUID();
  const report = { verdict: 'FAILED', scenarios: [{ name: 'header', status: 'fail' }] };
  await q(
    `INSERT INTO qa_reports (id, task_id, pull_request_id, run_id, head_sha, verdict, report, all_criteria_verified, stale, created_at)
     VALUES ($1, $2, $3, $4, $5, 'FAILED', $6, false, true, now() - interval '1 hour')`,
    [id, f.task.id, f.pr.id, f.qaRun.id, H, JSON.stringify(report)],
  );
  await q(
    `INSERT INTO bug_reports (id, qa_report_id, task_id, title, severity, body) VALUES (gen_random_uuid(), $1, $2, 'No header row', 'HIGH', '{"steps":["npm test"]}')`,
    [id, f.task.id],
  );
  return { id, report };
}
const finding = (repoId: string, severity: string, status: string, title: string, ageMin: number) =>
  q(
    `INSERT INTO security_findings (id, repository_id, head_sha, source, scanner, severity, file, line, title, details, status, created_at)
     VALUES (gen_random_uuid(), $1, $2, 'scanner', 'semgrep', $3, 'src/a.ts', 1, $4, '{}', $5, now() - make_interval(mins => $6))`,
    [repoId, H, severity, title, status, ageMin],
  );

describe('QA reports and test runs (M6b)', () => {
  it("a task's QA reports list newest first with the bug count", async () => {
    const f = await qaPassed(h);
    await failedReport(f);
    const { items } = await get(`/api/v1/tasks/${f.task.id}/qa-reports`);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ taskId: f.task.id, pullRequestId: f.pr.id, verdict: 'PASSED', allCriteriaVerified: true, stale: false, bugs: 0, headSha: H });
    expect(items[1]).toMatchObject({ verdict: 'FAILED', stale: true, bugs: 1 });
  });

  it('a QA report comes with its bug reports', async () => {
    const f = await qaPassed(h);
    const { id, report } = await failedReport(f);
    const body = await get(`/api/v1/qa-reports/${id}`);
    expect(body).toMatchObject({ id, verdict: 'FAILED', report, bugs: 1, bugReports: [{ title: 'No header row', severity: 'HIGH', status: 'open', body: { steps: ['npm test'] }, reproduced: null }] });
  });

  it("a test run shows its artifacts' metadata and nothing internal", async () => {
    const f = await qaPassed(h);
    const [run] = await q<{ id: string }>('SELECT tr.id FROM test_runs tr WHERE tr.workspace_id = $1 ORDER BY tr.created_at LIMIT 1', [f.workspace.id]);
    const artifact = randomUUID();
    await q(
      `INSERT INTO artifacts (id, project_id, run_id, kind, media_type, size_bytes, sha256, storage_path) VALUES ($1, $2, NULL, 'log', 'text/plain', 2048, $3, '/var/lib/aether/artifacts/x.log')`,
      [artifact, f.task.projectId, 'e'.repeat(64)],
    );
    await q('UPDATE test_runs SET stdout_artifact_id = $2 WHERE id = $1', [run!.id, artifact]);
    const body = await get(`/api/v1/test-runs/${run!.id}`);
    expect(body).toMatchObject({
      id: run!.id, workspaceId: f.workspace.id, taskId: f.task.id, headSha: H, suite: 'unit', argv: ['npm', 'test'], exitCode: 0,
      artifacts: [{ id: artifact, role: 'stdout', kind: 'log', mediaType: 'text/plain', sizeBytes: 2048, sha256: 'e'.repeat(64), redacted: false }],
    });
    for (const k of ['executorSignature', 'record']) expect(body).not.toHaveProperty(k);
    expect(body.artifacts[0]).not.toHaveProperty('storagePath');
    expect(JSON.stringify(body)).not.toContain('/var/lib/aether/artifacts');
  });

  it('unknown ids → 404', async () => {
    await get(`/api/v1/tasks/${randomUUID()}/qa-reports`, 404);
    await get(`/api/v1/qa-reports/${randomUUID()}`, 404);
    await get(`/api/v1/test-runs/${randomUUID()}`, 404);
    await get(`/api/v1/projects/${randomUUID()}/security-findings`, 404);
  });
});

describe("a project's security findings (M6b)", () => {
  it('worst first, filtered by status and severity', async () => {
    const f = await h.completedTask();
    const other = await h.completedTask();
    await finding(f.repo.id, 'LOW', 'open', 'Weak hash', 3);
    await finding(f.repo.id, 'CRITICAL', 'open', 'SQL injection', 2);
    await finding(f.repo.id, 'HIGH', 'false_positive', 'Path traversal', 1);
    await finding(other.repo.id, 'CRITICAL', 'open', 'Elsewhere', 0);
    const base = `/api/v1/projects/${f.task.projectId}/security-findings`;
    const titles = (b: { items: { title: string }[] }) => b.items.map((i) => i.title);
    const all = await get(base);
    expect(titles(all)).toEqual(['SQL injection', 'Path traversal', 'Weak hash']);
    expect(all.items[0]).toMatchObject({ severity: 'CRITICAL', repositoryId: f.repo.id, repositoryFullName: f.repo.full, scanner: 'semgrep', status: 'open' });
    expect(titles(await get(`${base}?status=open`))).toEqual(['SQL injection', 'Weak hash']);
    expect(titles(await get(`${base}?severity=HIGH`))).toEqual(['Path traversal']);
    await get(`${base}?severity=nope`, 400);
  });
});
