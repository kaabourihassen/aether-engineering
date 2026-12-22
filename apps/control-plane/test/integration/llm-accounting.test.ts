import { newId } from '../../src/common/ids.js';
import { PricingService } from '../../src/agents/pricing.service.js';
import { bearer, createOwner, type Infra, login, startApp, startInfra, type TestApp, usage } from './harness.js';
import { executorUp } from './runtime-sim.js';
import request from 'supertest';
import { hashPassword } from '../../src/auth/password.js';

let infra: Infra;
let t: TestApp;
let po: Awaited<ReturnType<typeof login>>;
let seq = 0;

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  await createOwner(t);
  po = await login(t);
});
beforeEach(() => executorUp(t)); // IN-58: developer runs are claimable only while Docker is up
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

/** A claimed backend-developer run (priced models) and its capability token. */
async function claimedRun(agentKey = 'backend-developer') {
  const res = await po.agent.post('/api/v1/runs').set('x-csrf-token', po.csrf).set('Idempotency-Key', `k-${++seq}`).send({ agentKey, purpose: 'test', input: {} });
  expect(res.status).toBe(201);
  const c = await t.http.post(`/internal/v1/runs/${res.body.id}/claim`).set(bearer(t.config.serviceTokens.agentRuntime)).send({ workerId: 'w', runtimeVersion: '0.1.0' });
  expect(c.status).toBe(200);
  return { id: res.body.id as string, token: c.body.capabilityToken as string };
}

const M = 1_000_000;
function llmCall(model: string, u: { input: number; output: number; cached: number; cacheWrite?: number }, claimedCost = 0.01) {
  return {
    eventId: newId(),
    at: new Date().toISOString(),
    step: 1,
    type: 'llm_call',
    model,
    usage: { ...usage(), inputTokens: u.input, outputTokens: u.output, cachedInputTokens: u.cached, cacheWriteTokens: u.cacheWrite ?? 0, costUsd: claimedCost, llmCalls: 1 },
    latencyMs: 1200,
    stopReason: 'end_turn',
  };
}
const send = (run: { id: string; token: string }, events: object[]) =>
  t.http.post(`/internal/v1/runs/${run.id}/events`).set(bearer(run.token)).send({ events });
const llmRows = async (runId: string) =>
  (await infra.ownerPool.query('SELECT model, provider, input_tokens, output_tokens, cached_tokens, cache_write_tokens, cost_usd::float AS cost FROM llm_calls WHERE run_id = $1 ORDER BY occurred_at', [runId])).rows;

describe('PricingService.cost (IN-19)', () => {
  it('charges input, output, cache reads and cache writes (1.25 × input) per million tokens', () => {
    const price = { provider: 'anthropic', model: 'm', effectiveFrom: '2026-12-01', inputPerMtok: '2.0000', outputPerMtok: '10.0000', cachedInputPerMtok: '0.1000' };
    expect(t.app.get(PricingService).cost({ inputTokens: M, outputTokens: M / 2, cachedInputTokens: 2 * M, cacheWriteTokens: M }, price)).toBeCloseTo(2 + 5 + 0.2 + 2.5, 6);
  });
});

describe('llm call accounting', () => {
  it('records each llm_call with a cost computed from model_prices, whatever the runtime claimed (Review Focus 5)', async () => {
    const run = await claimedRun();
    expect((await send(run, [llmCall('claude-sonnet-5-5', { input: M, output: M / 2, cached: 2 * M }, 0.0001)])).status).toBe(202);
    expect(await llmRows(run.id)).toEqual([
      { model: 'claude-sonnet-5-5', provider: 'anthropic', input_tokens: M, output_tokens: M / 2, cached_tokens: 2 * M, cache_write_tokens: 0, cost: 7.2 },
    ]);
  });

  it('a model with no price is stored at cost 0 and audited as run.cost_unpriced', async () => {
    const run = await claimedRun();
    await send(run, [llmCall('claude-unknown-9', { input: 10, output: 10, cached: 0 }, 3)]);
    expect((await llmRows(run.id))[0]).toMatchObject({ model: 'claude-unknown-9', cost: 0 });
    const { rows } = await infra.ownerPool.query(`SELECT data FROM audit.events WHERE action = 'run.cost_unpriced' AND subject_id = $1`, [run.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].data).toMatchObject({ model: 'claude-unknown-9' });
  });

  it('replaying the same event batch does not duplicate llm_calls', async () => {
    const run = await claimedRun();
    const batch = [llmCall('claude-opus-5-5', { input: 1000, output: 100, cached: 0 })];
    await send(run, batch);
    await send(run, batch);
    expect(await llmRows(run.id)).toHaveLength(1);
  });

  it('complete sets the run totals to the sums over llm_calls; a run without llm calls keeps the reported usage', async () => {
    const run = await claimedRun();
    await send(run, [
      llmCall('claude-sonnet-5-5', { input: M, output: 0, cached: 0 }),
      llmCall('claude-opus-5-5', { input: 0, output: M / 10, cached: M }),
    ]);
    const reported = { ...usage(500), inputTokens: 1, outputTokens: 1, costUsd: 0.0001, llmCalls: 1 };
    const result = { schemaVersion: '1', status: 'succeeded', output: {}, outputSchema: 'outputs/ImplementationReport@1', handoffs: [], escalations: [], usage: reported };
    expect((await t.http.post(`/internal/v1/runs/${run.id}/complete`).set(bearer(run.token)).send(result)).status).toBe(200);
    const final = (await po.agent.get(`/api/v1/runs/${run.id}`)).body;
    expect(final).toMatchObject({ inputTokens: M, outputTokens: M / 10, cachedTokens: M, llmCalls: 2, durationMs: 500 });
    expect(final.costUsd).toBeCloseTo(2 + 2 + 0.2, 4);

    const echo = await claimedRun('echo');
    const echoResult = { ...result, output: { echo: 'x', steps: 1 }, outputSchema: 'outputs/EchoOutput@1', usage: { ...usage(7), llmCalls: 0 } };
    await t.http.post(`/internal/v1/runs/${echo.id}/complete`).set(bearer(echo.token)).send(echoResult);
    expect((await po.agent.get(`/api/v1/runs/${echo.id}`)).body).toMatchObject({ llmCalls: 0, costUsd: 0, durationMs: 7 });
  });
});

describe('model prices API', () => {
  it('a retried run is claimed with what earlier attempts spent, so the retry gets no fresh budget (final review)', async () => {
    const run = await claimedRun();
    expect((await send(run, [llmCall('claude-sonnet-5-5', { input: M, output: M / 2, cached: 0 })])).status).toBe(202);
    const failed = await t.http.post(`/internal/v1/runs/${run.id}/fail`).set(bearer(run.token))
      .send({ workerId: 'w', error: { class: 'TRANSIENT_INFRA', code: 'LLM_UNAVAILABLE', message: 'overloaded' } });
    expect(failed.status).toBe(200);
    const again = await t.http.post(`/internal/v1/runs/${run.id}/claim`).set(bearer(t.config.serviceTokens.agentRuntime)).send({ workerId: 'w2', runtimeVersion: '0.1.0' });
    expect(again.status).toBe(200);
    expect(again.body.run.spent).toEqual({ costUsd: 7, outputTokens: M / 2 }); // $2 in + $5 out at sonnet rates
  });

  it('a first claim reports nothing spent', async () => {
    const run = await claimedRun();
    const res = await t.http.post(`/internal/v1/runs/${run.id}/claim`).set(bearer(t.config.serviceTokens.agentRuntime)).send({ workerId: 'w', runtimeVersion: '0.1.0' });
    expect(res.body.run.spent).toEqual({ costUsd: 0, outputTokens: 0 });
  });

  it('lists prices; a maintainer cannot change them; an owner adds a row that prices later calls only', async () => {
    const list = await po.agent.get('/api/v1/settings/model-prices');
    expect(list.status).toBe(200);
    expect(list.body.items).toContainEqual(expect.objectContaining({ provider: 'anthropic', model: 'claude-haiku-5-5', inputPerMtok: 0.1 }));

    const email = 'prices-maintainer@aether.test';
    await infra.ownerPool.query(`INSERT INTO users (id, email, display_name, role, password_hash) VALUES ($1,$2,'m','maintainer',$3)`, [newId(), email, await hashPassword('another long passphrase')]);
    const m = request.agent(t.app.getHttpServer());
    const ml = await m.post('/api/v1/auth/login').send({ email, password: 'another long passphrase' });
    const body = { provider: 'anthropic', model: 'claude-haiku-5-5', inputPerMtok: 1, outputPerMtok: 5, cachedInputPerMtok: 0.1 };
    expect((await m.put('/api/v1/settings/model-prices').set('x-csrf-token', ml.body.csrfToken).send(body)).status).toBe(403);

    const run = await claimedRun();
    await send(run, [llmCall('claude-haiku-5-5', { input: M, output: 0, cached: 0 })]);
    const put = await po.agent.put('/api/v1/settings/model-prices').set('x-csrf-token', po.csrf).send(body);
    expect(put.status).toBe(200);
    await send(run, [llmCall('claude-haiku-5-5', { input: M, output: 0, cached: 0 })]);
    expect((await llmRows(run.id)).map((r) => r.cost)).toEqual([0.1, 1]);
    const { rows } = await infra.ownerPool.query(`SELECT count(*)::int AS n FROM audit.events WHERE action = 'settings.model_price_set'`);
    expect(rows[0].n).toBe(1);
  });
});
