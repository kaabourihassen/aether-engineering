import type { ArchitectureProposal, ProjectPlan, TaskBreakdown } from '@aether/contracts';
import { SchedulerService } from '../../src/scheduler/scheduler.service.js';
import { drainGithubSync } from '../support/drain-queue.js';
import { login } from './harness.js';
import { fixture, Po, SAMPLE_REQUIREMENTS } from './planning-sim.js';
import { claim, complete, runToCompletion } from './runtime-sim.js';
import { H, usePrHarness } from './pr-harness.js';

/**
 * M5 AC 1 (IN-111): one fixture repository from a requirement to a pending merge approval. The platform is the real
 * control plane; GitHub and the executor are the in-process fakes every M4/M5 test uses (no GitHub App is registered),
 * and each agent's completion is its contract fixture or a minimal report (agents are simulated; their live behaviour
 * is covered by the agent evals). The PO only sets the project up, submits the requirement and decides approvals.
 */
const h = usePrHarness();
const { q, deliver, taskRow } = h;
const DIFF = 'diff --git a/src/products/products.sql b/src/products/products.sql\n--- /dev/null\n+++ b/src/products/products.sql\n@@ -0,0 +1 @@\n+CREATE TABLE products (id uuid primary key);\n';
const runsOf = (taskId: string, purpose: string) =>
  q<{ id: string }>('SELECT id FROM agent_runs WHERE task_id = $1 AND purpose = $2 ORDER BY queued_at', [taskId, purpose]);
async function finish(runId: string, output: object, schema: string, token?: string) {
  const res = await complete(h.t, runId, token ?? (await claim(h.t, runId)), output as never, schema);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await h.relay();
  await drainGithubSync(h.t);
}

describe('the quality flow end to end on a fixture repository (M5 AC 1)', () => {
  it('requirement → plan → tasks → PR → review → QA → merge approval request, with no human action besides approvals', async () => {
    const { agent, csrf } = await login(h.t);
    const po = new Po(h.t, h.infra, agent, csrf);
    // Setup by the PO: a project and its GitHub repository.
    const projectId = await po.project();
    const repo = await h.githubRepo(projectId);
    const since = new Date();
    // The requirement.
    const submitted = await po.submit(projectId, SAMPLE_REQUIREMENTS);
    expect(submitted.status, JSON.stringify(submitted.body)).toBeLessThan(300);

    // PM → plan approval → TL architecture → ADR approvals → breakdown.
    await runToCompletion(h.t, (await po.runs(projectId, 'project-manager'))[0]!.id, fixture<ProjectPlan>('ProjectPlan.sample-shop') as never, 'outputs/ProjectPlan@1');
    const [plan] = await po.approvals(projectId, 'plan');
    expect((await po.post(`/api/v1/approvals/${plan!.id}/approve`)).status).toBe(200);
    const [architecture] = (await po.runs(projectId, 'tech-lead')).filter((r) => r.purpose === 'architecture');
    await runToCompletion(h.t, architecture!.id, fixture<ArchitectureProposal>('ArchitectureProposal.sample-shop') as never, 'outputs/ArchitectureProposal@1');
    for (const a of await po.approvals(projectId, 'architecture')) expect((await po.post(`/api/v1/approvals/${a.id}/approve`)).status).toBe(200);
    const [breakdown] = (await po.runs(projectId, 'tech-lead')).filter((r) => r.purpose === 'breakdown');
    await runToCompletion(h.t, breakdown!.id, { ...fixture<TaskBreakdown>('TaskBreakdown.sample-shop'), storyId: breakdown!.task_id }, 'outputs/TaskBreakdown@1');
    const [task] = await q<{ id: string; status: string; repository_id: string }>(
      "SELECT id, status, repository_id FROM tasks WHERE project_id = $1 AND kind = 'task' AND status = 'READY'", [projectId]);
    expect(task).toMatchObject({ repository_id: repo.id });

    // The scheduler assigns it and the workspace is provisioned; the developer's run commits H with a green suite.
    await h.t.app.get(SchedulerService).tick();
    await h.relay();
    const [ws] = await q<{ id: string; branch: string }>("SELECT id, branch FROM workspaces WHERE task_id = $1 AND mode = 'write'", [task!.id]);
    h.bindWorkspace(ws!.id, repo.full, ws!.branch);
    h.setHead(ws!.id, H);
    const [dev] = await runsOf(task!.id, 'implementation');
    const devToken = await claim(h.t, dev!.id);
    await h.testRun(ws!.id, 'unit', H);
    const criteria = await q<{ id: string }>('SELECT id FROM acceptance_criteria WHERE task_id = $1 ORDER BY position', [task!.id]);
    await finish(dev!.id, {
      taskId: task!.id, branch: ws!.branch, headSha: H, objective: 'Products table', summary: 'Adds the migration',
      filesChanged: [{ path: 'src/products/products.sql', changeType: 'added', purpose: 'table' }], technicalDecisions: [], testsExecuted: [],
      acceptanceCriteria: criteria.map((c) => ({ criterionId: c.id, status: 'met', evidence: 'products.spec.ts' })),
      addressedFindings: [], knownLimitations: [], newDependencies: [],
    }, 'outputs/ImplementationReport@1', devToken);

    // The platform pushes the branch and opens the PR (T6), then the review job.
    await deliver();
    const [pr] = await q<{ id: string; number: number; head_sha: string }>('SELECT id, number, head_sha FROM pull_requests WHERE task_id = $1', [task!.id]);
    expect(pr).toMatchObject({ head_sha: H });
    h.fake.diffs[`${repo.full}#${pr!.number}`] = DIFF;
    await deliver();
    const [review] = await runsOf(task!.id, 'review');
    await finish(review!.id, { pullRequestId: pr!.id, headSha: H, outcome: 'APPROVED', summary: 'Correct.', criteriaAssessment: [], findings: [] }, 'outputs/ReviewReport@1');
    const [qa] = await runsOf(task!.id, 'qa');
    const qaToken = await claim(h.t, qa!.id);
    const evidence = await h.testRun(ws!.id, 'unit', H, 0, qa!.id);
    await finish(qa!.id, {
      pullRequestId: pr!.id, headSha: H, verdict: 'PASSED', regressions: [], flaky: [], bugReports: [],
      scenarios: criteria.map((c) => ({ criterionId: c.id, name: 'table', steps: ['npm test'], expected: 'ok', actual: 'ok', status: 'pass', testRunId: evidence })),
    }, 'outputs/QAReport@1', qaToken);

    // The merge approval request, bound to the head, awaits the PO.
    expect((await taskRow(task!.id)).status).toBe('AWAITING_HUMAN_APPROVAL');
    const merge = await q<{ status: string; bound_sha: string }>("SELECT status, bound_sha FROM approvals WHERE subject_id = $1 AND kind = 'merge'", [task!.id]);
    expect(merge).toEqual([{ status: 'pending', bound_sha: H }]);
    expect(h.fake.pulls.filter((p) => p.head.ref === ws!.branch)).toHaveLength(1);
    const path = await q<{ to_status: string }>('SELECT to_status FROM task_transitions WHERE task_id = $1 ORDER BY occurred_at, id', [task!.id]);
    expect(path.map((p) => p.to_status)).toEqual([
      'PLANNING', 'READY', 'ASSIGNED', 'IN_PROGRESS', 'IMPLEMENTATION_COMPLETE', 'PR_OPEN', 'IN_REVIEW', 'REVIEW_APPROVED',
      'QA_IN_PROGRESS', 'QA_PASSED', 'AWAITING_HUMAN_APPROVAL',
    ]);
    // No human moved the task; every human decision after the requirement was an approval.
    expect(await q("SELECT 1 FROM task_transitions WHERE task_id = $1 AND actor->>'type' = 'human'", [task!.id])).toHaveLength(0);
    const human = await q<{ action: string; subject_id: string; data: { runId?: string } }>(
      "SELECT action, subject_id, data FROM audit.events WHERE project_id = $1 AND actor->>'type' = 'human' AND occurred_at >= $2 ORDER BY seq", [projectId, since]);
    // The requirement itself: its draft, its submission and the PM run the submission starts in the same transaction.
    const pmRun = human.find((e) => e.action === 'requirements.submitted')?.data.runId;
    expect(pmRun).toBeDefined();
    const decisions = human.filter((e) => !['requirements.draft_created', 'requirements.submitted'].includes(e.action) && !(e.action === 'run.created' && e.subject_id === pmRun));
    expect(decisions.length).toBeGreaterThan(0);
    expect(decisions.filter((e) => !e.action.startsWith('approval.'))).toEqual([]);
  });
});
