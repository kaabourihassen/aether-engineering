import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { controlPlane, email, guard, login, newProject, password, sampleRequirements, secretFile, submitRequirements, uniqueKey } from './support';

const usage = { inputTokens: 1200, outputTokens: 80, cachedInputTokens: 0, costUsd: 0.001, llmCalls: 1, toolCalls: 0, durationMs: 900 };
const BUDGET_MS = 2000;

/**
 * M6 AC 2 (IN-119): the live run view shows LLM calls, tool calls and narration within 2 s of occurrence. The CI
 * stack runs no agent runtime, so this test is the runtime: it claims the queued PM run with the runtime service
 * token and posts one event of each kind, timing each from the POST to the row being visible.
 */
test('live run view shows LLM calls, tool calls and narration within 2 s (M6 AC 2)', async ({ page, request }) => {
  test.skip(!email || !password, 'set AETHER_OWNER_EMAIL and AETHER_OWNER_PASSWORD');
  const g = await guard(page);
  const key = uniqueKey('L');
  await login(page);
  await newProject(page, key);
  await submitRequirements(page, sampleRequirements());
  await page.getByRole('tab', { name: 'Runs' }).click();
  const link = page.getByRole('table', { name: 'Runs' }).getByRole('link', { name: 'project-manager' });
  await expect(link).toBeVisible();
  const runId = /\/runs\/([0-9a-f-]{36})/.exec((await link.getAttribute('href')) ?? '')?.[1];
  expect(runId).toBeDefined();

  // Claim it as the runtime would (an executor heartbeat first: sandbox runs are claimable only while Docker is up).
  await request.post(`${controlPlane}/internal/v1/workers/heartbeat`, {
    headers: { authorization: `Bearer ${secretFile('executor_service_token')}` },
    data: { workerId: 'e2e-executor', kind: 'executor', version: '0.1.0', capacity: 1, inFlight: 0, meta: { docker: 'up', running: 0 } },
  });
  const claim = await request.post(`${controlPlane}/internal/v1/runs/${runId}/claim`, {
    headers: { authorization: `Bearer ${secretFile('runtime_service_token')}` },
    data: { workerId: 'e2e', runtimeVersion: '0.1.0' },
  });
  expect(claim.status(), await claim.text()).toBe(200);
  const token = ((await claim.json()) as { capabilityToken: string }).capabilityToken;

  await link.click();
  await expect(page.getByText('Live', { exact: true })).toBeVisible(); // the stream is connected before the clock starts

  const base = () => ({ eventId: randomUUID(), at: new Date().toISOString(), step: 1 });
  const events: [string, string, Record<string, unknown>][] = [
    ['LLM call', `e2e-model-${key}`, { type: 'llm_call', model: `e2e-model-${key}`, usage, latencyMs: 900, stopReason: 'end_turn' }],
    ['tool call', `e2e_probe_${key}`, { type: 'tool_call_started', toolCallId: randomUUID(), tool: `e2e_probe_${key}`, inputDigest: `sha256:${'a'.repeat(64)}` }],
    ['narration', `narration ${key}`, { type: 'message', role: 'assistant', text: `narration ${key}` }],
  ];
  for (const [kind, unique, event] of events) {
    const t0 = Date.now();
    const sent = await request.post(`${controlPlane}/internal/v1/runs/${runId}/events`, {
      headers: { authorization: `Bearer ${token}` },
      data: { events: [{ ...base(), ...event }] },
    });
    expect(sent.status(), await sent.text()).toBe(202);
    await expect(page.getByText(unique).first()).toBeVisible({ timeout: BUDGET_MS });
    const ms = Date.now() - t0;
    test.info().annotations.push({ type: 'latency', description: `${kind}: ${ms} ms` });
    // eslint-disable-next-line no-console -- the measured evidence, printed by the list reporter in the CI log
    console.log(`M6 AC 2 latency — ${kind}: ${ms} ms`);
    expect(ms, `${kind} shown after ${ms} ms`).toBeLessThan(BUDGET_MS);
  }

  // Hand the run back (a worker's infrastructure failure re-queues it) so nothing holds a lease after the test.
  const fail = await request.post(`${controlPlane}/internal/v1/runs/${runId}/fail`, {
    headers: { authorization: `Bearer ${token}` },
    data: { workerId: 'e2e', error: { class: 'TRANSIENT_INFRA', code: 'E2E_DONE', message: 'end of the live-view timing test' } },
  });
  expect(fail.status(), await fail.text()).toBe(200);
  await g.assertClean();
});
