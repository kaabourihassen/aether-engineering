import type TestAgent from 'supertest/lib/agent.js';
import { AgentEvalsService } from '../../src/agents/agent-evals.service.js';
import { createOwner, type Infra, login, startApp, startInfra, type TestApp } from './harness.js';

let infra: Infra;
let t: TestApp;
let agent: TestAgent;
let evals: AgentEvalsService;

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
  ({ agent } = await login(t));
  evals = t.app.get(AgentEvalsService);
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

const SHA = '4568e55067f004fc1fd6357da9269af7ccc527e49768fc0f347b9de18d0647da';
const output = (over: { agent?: string; version?: string } = {}) => ({
  results: [{ id: 'code-reviewer/sql-injection-search', detected: [true], approved: false, blocked: true, error: null }],
  summary: { items: 1, seeded: 1, detected: 1, recall: 0.95, seeded_approvals: 0, clean_block_rate: 0.4, errors: 0, passed: true, misses: [] },
  provenance: { agent: over.agent ?? 'code-reviewer', version: over.version ?? '1.1.0', promptSha256: SHA, provider: 'claude-code' },
});
const rows = async () => Number((await infra.ownerPool.query('SELECT count(*) FROM agent_eval_results')).rows[0].count);
const RAN = new Date('2026-12-23T12:00:00Z');

describe('agent eval results (M6a Task 1)', () => {
  it('imports a reviewer eval output and shows it on the agent', async () => {
    const { id } = await evals.import(output(), RAN);
    const res = await agent.get('/api/v1/agents/code-reviewer').expect(200);
    const e = res.body.evals.find((x: { id: string }) => x.id === id);
    expect(e).toMatchObject({ suite: 'code-reviewer', version: '1.1.0', promptSha256: SHA, provider: 'claude-code', passed: true, ranAt: RAN.toISOString() });
    expect(e.summary.recall).toBe(0.95);
    const audit = await infra.ownerPool.query(`SELECT actor, data FROM audit.events WHERE action = 'agent_eval.imported' AND subject_id = $1`, [id]);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].actor).toEqual({ type: 'system', component: 'cli' });
  });

  it('refuses an unknown agent and writes nothing', async () => {
    const before = await rows();
    await expect(evals.import(output({ agent: 'nope' }), RAN)).rejects.toThrow('unknown agent nope');
    expect(await rows()).toBe(before);
  });

  it('refuses a malformed file and writes nothing', async () => {
    const before = await rows();
    const { provenance: _p, ...bad } = output();
    await expect(evals.import(bad, RAN)).rejects.toThrow(/provenance/);
    await expect(evals.import('not json', RAN)).rejects.toThrow();
    expect(await rows()).toBe(before);
  });

  it('keeps an eval of a version that is not active', async () => {
    const { id } = await evals.import(output({ version: '0.9.0' }), RAN);
    const res = await agent.get('/api/v1/agents/code-reviewer').expect(200);
    expect(res.body.evals.find((x: { id: string }) => x.id === id).version).toBe('0.9.0');
    expect(res.body.activeVersion).not.toBe('0.9.0');
  });

  it('an agent with no evals has an empty list', async () => {
    const res = await agent.get('/api/v1/agents/tech-lead').expect(200);
    expect(res.body.evals).toEqual([]);
  });
});
