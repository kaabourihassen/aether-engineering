/** Shared steps for the planning scenarios: a project, a submitted requirements document, the PM's plan. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Infra, TestApp } from './harness.js';
import type { ArchitectureProposal, ProjectPlan } from '@aether/contracts';
import { runToCompletion, type SimResponse } from './runtime-sim.js';

const FIXTURES = join(import.meta.dirname, '..', '..', '..', '..', 'packages', 'contracts', 'fixtures');
export const SAMPLE_REQUIREMENTS = readFileSync(join(FIXTURES, 'requirements', 'sample-shop.md'), 'utf8');
export const fixture = <T = Record<string, unknown>>(name: string): T =>
  JSON.parse(readFileSync(join(FIXTURES, 'outputs', `${name}.json`), 'utf8')) as T;

type Agent = ReturnType<typeof import('supertest').agent>;

export class Po {
  private seq = 0;
  constructor(
    readonly t: TestApp,
    readonly infra: Infra,
    readonly agent: Agent,
    readonly csrf: string,
  ) {}

  post(path: string, body: unknown = {}) {
    return this.agent.post(path).set('x-csrf-token', this.csrf).send(body as object);
  }

  async project(): Promise<string> {
    const res = await this.post('/api/v1/projects', { key: `PL${++this.seq}${Date.now() % 10_000}`, name: `Planning ${this.seq}` });
    if (res.status !== 201) throw new Error(`project: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.id as string;
  }

  /** Creates a draft (the sample by default) and submits it; returns the submit response. */
  async submit(projectId: string, bodyMd = SAMPLE_REQUIREMENTS): Promise<SimResponse> {
    const draft = await this.post(`/api/v1/projects/${projectId}/requirements`, { title: 'Sample shop', bodyMd });
    return this.post(`/api/v1/projects/${projectId}/requirements/${draft.body.revision}/submit`);
  }

  /** The workflow runs of a project, oldest first. */
  async runs(projectId: string, agentKey?: string) {
    const r = await this.infra.ownerPool.query(
      `SELECT id, agent_key, purpose, status, input, error, task_id, project_id, directive FROM agent_runs
       WHERE project_id = $1 AND ($2::text IS NULL OR agent_key = $2) ORDER BY queued_at, id`,
      [projectId, agentKey ?? null],
    );
    return r.rows as { id: string; agent_key: string; purpose: string; status: string; input: Record<string, unknown>; error: Record<string, unknown> | null; task_id: string | null; directive: string }[];
  }

  async approvals(projectId: string, kind?: string) {
    const r = await this.infra.ownerPool.query(
      `SELECT id, kind, status, summary, subject_type, subject_id, details FROM approvals WHERE project_id = $1 AND ($2::text IS NULL OR kind = $2) ORDER BY created_at, id`,
      [projectId, kind ?? null],
    );
    return r.rows as { id: string; kind: string; status: string; summary: string; subject_type: string; subject_id: string; details: Record<string, unknown> }[];
  }
}

/** A project whose plan is approved and whose architecture (both ADRs) is accepted: the first breakdown run waits. */
export async function readyForBreakdown(po: Po, opts: { repositories: number }): Promise<{ projectId: string; repoIds: string[] }> {
  const projectId = await po.project();
  const repoIds: string[] = [];
  for (let i = 0; i < opts.repositories; i++) {
    const r = await po.post(`/api/v1/projects/${projectId}/repositories`, { fullName: `acme/shop-${i}-${projectId.slice(0, 6)}`, defaultBranch: 'main', enabled: true });
    repoIds.push(r.body.id as string);
  }
  await po.submit(projectId);
  await runToCompletion(po.t, (await po.runs(projectId))[0]!.id, fixture<ProjectPlan>('ProjectPlan.sample-shop') as never, 'outputs/ProjectPlan@1');
  await po.post(`/api/v1/approvals/${(await po.approvals(projectId, 'plan'))[0]!.id}/approve`);
  const [architecture] = (await po.runs(projectId, 'tech-lead')).filter((r) => r.purpose === 'architecture');
  await runToCompletion(po.t, architecture!.id, fixture<ArchitectureProposal>('ArchitectureProposal.sample-shop') as never, 'outputs/ArchitectureProposal@1');
  for (const a of await po.approvals(projectId, 'architecture')) await po.post(`/api/v1/approvals/${a.id}/approve`);
  return { projectId, repoIds };
}
