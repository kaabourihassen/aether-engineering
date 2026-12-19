import type { Actor } from '../../src/audit/audit-hash.js';
import { ApprovalsService } from '../../src/approvals/approvals.service.js';
import { DB, type Db } from '../../src/database/database.module.js';
import { ProjectsService } from '../../src/projects/projects.service.js';
import { RunsService } from '../../src/runs/runs.service.js';
import { WorkflowHooks } from '../../src/workflow/policy-hooks.js';
import { createOwner, type Infra, startApp, startInfra, type TestApp } from './harness.js';
import { claim, claimClaims, complete } from './runtime-sim.js';

let infra: Infra;
let t: TestApp;
let db: Db;
let runs: RunsService;
let hooks: WorkflowHooks;
let projectId: string;
let ownerId: string;
const sys: Actor = { type: 'system', component: 'test' };
let seq = 0;

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
  db = t.app.get<Db>(DB);
  runs = t.app.get(RunsService);
  hooks = t.app.get(WorkflowHooks);
  ownerId = (await infra.ownerPool.query('SELECT id FROM users LIMIT 1')).rows[0].id;
  projectId = (await t.app.get(ProjectsService).create({ key: 'HK', name: 'Hooks' }, { type: 'human', userId: ownerId })).id;
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

const workflowRun = (agentKey: string, purpose: string, extra: { taskId?: string; key?: string } = {}) =>
  db.transaction((tx) =>
    runs.createForWorkflow(tx, { agentKey, purpose, input: {}, projectId, idempotencyKey: extra.key ?? `hk:${++seq}`, ...(extra.taskId ? { taskId: extra.taskId } : {}) }, sys),
  );

describe('workflow-created runs', () => {
  it('carry the project into the run and its capability token', async () => {
    const run = await workflowRun('echo', 'test');
    expect(run).toMatchObject({ projectId, agentKey: 'echo', purpose: 'test', status: 'QUEUED' });
    expect(claimClaims(await claim(t, run!.id)).prj).toBe(projectId);
  });

  it('select the output schema by purpose (IN-32)', async () => {
    expect((await workflowRun('tech-lead', 'breakdown'))!.outputSchema).toBe('outputs/TaskBreakdown@1');
    expect((await workflowRun('tech-lead', 'architecture'))!.outputSchema).toBe('outputs/ArchitectureProposal@1');
    expect((await workflowRun('project-manager', 'plan'))!.outputSchema).toBe('outputs/ProjectPlan@1');
  });

  it('are idempotent by key', async () => {
    const a = await workflowRun('echo', 'test', { key: 'same-key' });
    const b = await workflowRun('echo', 'test', { key: 'same-key' });
    expect(b!.id).toBe(a!.id);
    expect((await infra.ownerPool.query(`SELECT count(*)::int AS n FROM agent_runs WHERE idempotency_key = 'workflow:same-key'`)).rows[0].n).toBe(1);
  });

  it('a disabled agent gets no run, and the skip is audited', async () => {
    await infra.ownerPool.query(`UPDATE agents SET enabled = false WHERE key = 'qa-engineer'`);
    try {
      expect(await workflowRun('qa-engineer', 'test')).toBeNull();
      const audit = await infra.ownerPool.query(`SELECT data FROM audit.events WHERE action = 'workflow.activation_skipped' ORDER BY seq DESC LIMIT 1`);
      expect(audit.rows[0].data).toMatchObject({ agentKey: 'qa-engineer', purpose: 'test' });
    } finally {
      await infra.ownerPool.query(`UPDATE agents SET enabled = true WHERE key = 'qa-engineer'`);
    }
  });
});

describe('run completion hooks', () => {
  it('a hook error turns a successful completion into FAILED; a replayed completion does not call the hook again', async () => {
    let calls = 0;
    const off = hooks.onRunCompleting((_tx, run) => {
      if (run.purpose !== 'hook-test') return Promise.resolve();
      calls++;
      return Promise.resolve({ error: { class: 'OUTPUT_SCHEMA_VIOLATION' as const, code: 'TEST_INVALID', message: 'nope' } });
    });
    try {
      const run = (await workflowRun('echo', 'hook-test'))!;
      const token = await claim(t, run.id);
      const body = { echo: 'x', steps: 1 };
      expect((await complete(t, run.id, token, body, 'outputs/EchoOutput@1')).body).toEqual({ status: 'FAILED' });
      expect((await complete(t, run.id, token, body, 'outputs/EchoOutput@1')).status).toBe(409); // already FAILED, a different target
      expect(calls).toBe(1);
      const row = (await infra.ownerPool.query('SELECT status, error FROM agent_runs WHERE id = $1', [run.id])).rows[0];
      expect(row).toMatchObject({ status: 'FAILED', error: { code: 'TEST_INVALID' } });
    } finally {
      off();
    }
  });
});

describe('approval decision hooks', () => {
  const request = () =>
    db.transaction((tx) =>
      t.app.get(ApprovalsService).request(tx, { projectId, kind: 'plan', subjectType: 'project_plan', subjectId: projectId, summary: 's', details: {}, requestedBy: sys }),
    );

  it('run once per decision, inside its transaction: a failing hook rolls the decision back', async () => {
    const seen: string[] = [];
    const off = hooks.onApprovalDecided((_tx, approval) => {
      seen.push(approval.status);
      return approval.summary === 'boom' ? Promise.reject(new Error('hook failed')) : Promise.resolve();
    });
    try {
      const a = await request();
      await t.app.get(ApprovalsService).decide(a.id, 'approve', ownerId);
      expect(seen).toEqual(['approved']);

      const b = await request();
      await infra.ownerPool.query(`UPDATE approvals SET summary = 'boom' WHERE id = $1`, [b.id]);
      await expect(t.app.get(ApprovalsService).decide(b.id, 'reject', ownerId)).rejects.toThrow('hook failed');
      expect((await infra.ownerPool.query('SELECT status FROM approvals WHERE id = $1', [b.id])).rows[0].status).toBe('pending');
    } finally {
      off();
    }
  });
});
