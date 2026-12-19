import type { ProjectPlan } from '@aether/contracts';
import { createOwner, type Infra, login, startApp, startInfra, type TestApp } from './harness.js';
import { fixture, Po } from './planning-sim.js';
import { claim, complete, runToCompletion } from './runtime-sim.js';

let infra: Infra;
let t: TestApp;
let po: Po;
const PLAN = 'outputs/ProjectPlan@1';
const samplePlan = () => fixture<ProjectPlan>('ProjectPlan.sample-shop');
/** The sample plan without any trace for REQ-6: schema-valid, semantically invalid. */
const untracedPlan = (): ProjectPlan => ({ ...samplePlan(), traceability: samplePlan().traceability.filter((t) => t.requirementRef !== 'REQ-6') });

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
  const { agent, csrf } = await login(t);
  po = new Po(t, infra, agent, csrf);
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

describe('requirements submission → PM → plan approval (M2 AC 4)', () => {
  it('a submitted sample produces a schema-valid, fully traced plan as a pending approval', async () => {
    const projectId = await po.project();
    const submitted = await po.submit(projectId);
    expect(submitted.status).toBe(200);
    expect(submitted.body).toMatchObject({ status: 'submitted', requirementRefs: ['REQ-1', 'REQ-2', 'REQ-3', 'REQ-4', 'REQ-5', 'REQ-6'] });

    const [pm, ...others] = await po.runs(projectId);
    expect(others).toEqual([]);
    expect(pm).toMatchObject({ agent_key: 'project-manager', purpose: 'plan', status: 'QUEUED', project_id: projectId });
    expect(pm!.input).toMatchObject({ context: { project: { name: expect.any(String) } }, requirements: { revision: 1, refs: expect.arrayContaining(['REQ-6']) } });

    expect((await runToCompletion(t, pm!.id, samplePlan() as never, PLAN)).body).toEqual({ status: 'SUCCEEDED' });
    const [approval] = await po.approvals(projectId, 'plan');
    expect(approval).toMatchObject({ status: 'pending', subject_type: 'project_plan' });
    expect(approval!.summary).toContain('revision 1');
    const plans = await infra.ownerPool.query('SELECT status, approval_id, attempt FROM project_plans WHERE project_id = $1', [projectId]);
    expect(plans.rows).toEqual([{ status: 'pending', approval_id: approval!.id, attempt: 1 }]);
    // It is in the PO's approval centre.
    const listed = await po.agent.get('/api/v1/approvals?status=pending');
    expect(listed.body.items.map((a: { id: string }) => a.id)).toContain(approval!.id);
  });

  it('refuses a document without requirement ids, a second submit, and a disabled PM', async () => {
    const projectId = await po.project();
    const none = await po.submit(projectId, '# Wishes\n\nMake it nice.');
    expect(none.status).toBe(400);
    expect(none.body.code).toBe('VALIDATION_FAILED');

    expect((await po.submit(projectId)).status).toBe(200);
    expect((await po.post(`/api/v1/projects/${projectId}/requirements/2/submit`)).status).toBe(409); // already submitted

    await infra.ownerPool.query(`UPDATE agents SET enabled = false WHERE key = 'project-manager'`);
    try {
      const denied = await po.submit(projectId);
      expect(denied.status).toBe(409);
      expect(denied.body.code).toBe('POLICY_DENIED');
      const doc = await infra.ownerPool.query('SELECT status FROM requirement_documents WHERE project_id = $1 AND revision = 3', [projectId]);
      expect(doc.rows[0].status).toBe('draft'); // nothing happened
    } finally {
      await infra.ownerPool.query(`UPDATE agents SET enabled = true WHERE key = 'project-manager'`);
    }
  });

  it('an invalid plan never reaches the approval centre; re-planning is bounded (Review Focus 1)', async () => {
    const projectId = await po.project();
    await po.submit(projectId);
    for (let attempt = 1; attempt <= 3; attempt++) {
      const runs = await po.runs(projectId, 'project-manager');
      expect(runs).toHaveLength(attempt);
      const run = runs[attempt - 1]!;
      if (attempt > 1) expect(run.input.previousErrors).toEqual(['requirement REQ-6 is not traced to any story']);
      expect((await runToCompletion(t, run.id, untracedPlan() as never, PLAN)).body).toEqual({ status: 'FAILED' });
      const [failed] = await po.runs(projectId, 'project-manager').then((r) => r.filter((x) => x.id === run.id));
      expect(failed!.error).toMatchObject({ class: 'OUTPUT_SCHEMA_VIOLATION', code: 'PLAN_INVALID' });
      expect(failed!.error!.message).toContain('requirement REQ-6 is not traced to any story');
    }
    expect(await po.runs(projectId, 'project-manager')).toHaveLength(3); // no 4th attempt
    expect(await po.approvals(projectId)).toEqual([]);
    expect((await infra.ownerPool.query('SELECT count(*)::int AS n FROM project_plans WHERE project_id = $1', [projectId])).rows[0].n).toBe(0);
    const audit = await infra.ownerPool.query(`SELECT data FROM audit.events WHERE action = 'plan.failed' AND project_id = $1`, [projectId]);
    expect(audit.rows[0].data).toMatchObject({ revision: 1, attempts: 3 });
  });

  it('a new revision supersedes the old plan and cancels the old PM run (Review Focus 2)', async () => {
    const projectId = await po.project();
    await po.submit(projectId);
    const [run1] = await po.runs(projectId);
    await runToCompletion(t, run1!.id, samplePlan() as never, PLAN);
    const [oldApproval] = await po.approvals(projectId, 'plan');

    await po.submit(projectId); // revision 2
    expect((await po.approvals(projectId, 'plan'))[0]!.status).toBe('superseded');
    const docs = await infra.ownerPool.query('SELECT revision, status FROM requirement_documents WHERE project_id = $1 ORDER BY revision', [projectId]);
    expect(docs.rows).toEqual([{ revision: 1, status: 'superseded' }, { revision: 2, status: 'submitted' }]);
    expect((await po.post(`/api/v1/approvals/${oldApproval!.id}/approve`)).status).toBe(409);
    expect((await infra.ownerPool.query('SELECT status FROM project_plans WHERE approval_id = $1', [oldApproval!.id])).rows[0].status).toBe('superseded');

    // Revision 2's PM run is working when revision 3 arrives: it is told to cancel, and its plan is not accepted.
    const run2 = (await po.runs(projectId))[1]!;
    const token = await claim(t, run2.id);
    await po.submit(projectId); // revision 3
    const hb = await t.http.post(`/internal/v1/runs/${run2.id}/heartbeat`).set({ Authorization: `Bearer ${token}` }).send({ step: 1, usageSoFar: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0, llmCalls: 0, toolCalls: 0, durationMs: 0 }, status: 'running' });
    expect(hb.body.directive).toBe('cancel');
    expect((await complete(t, run2.id, token, samplePlan() as never, PLAN)).body).toEqual({ status: 'FAILED' });
    expect((await po.approvals(projectId, 'plan')).map((a) => a.status)).toEqual(['superseded']); // no plan for revision 2
    const run3 = (await po.runs(projectId))[2]!;
    expect(run3.input).toMatchObject({ requirements: { revision: 3 } });
  });

  it('a rejected plan starts a new PM run with the PO feedback', async () => {
    const projectId = await po.project();
    await po.submit(projectId);
    const [run1] = await po.runs(projectId);
    await runToCompletion(t, run1!.id, samplePlan() as never, PLAN);
    const [approval] = await po.approvals(projectId, 'plan');
    expect((await po.post(`/api/v1/approvals/${approval!.id}/reject`, { note: 'Split checkout from cart' })).status).toBe(200);
    const runs = await po.runs(projectId, 'project-manager');
    expect(runs).toHaveLength(2);
    expect(runs[1]!.input).toMatchObject({ feedback: 'Split checkout from cart', requirements: { revision: 1 } });
    expect((await infra.ownerPool.query('SELECT status FROM project_plans WHERE approval_id = $1', [approval!.id])).rows[0].status).toBe('rejected');
  });
});
