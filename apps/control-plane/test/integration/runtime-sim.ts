/** Stands in for the Python runtime: claim a run with the service token, then complete it with a given output. */
import { bearer, type TestApp, usage } from './harness.js';

export interface SimResponse {
  status: number;
  body: Record<string, unknown>;
}

/** IN-58: sandbox runs are claimable only while an executor reports Docker up, so the simulator keeps one alive. */
export async function executorUp(t: TestApp): Promise<void> {
  const res = await t.http.post('/internal/v1/workers/heartbeat').set(bearer(t.config.serviceTokens.executor)).send({
    workerId: 'sim-executor', kind: 'executor', version: '0.1.0', capacity: 4, inFlight: 0, meta: { docker: 'up', running: 0 },
  });
  if (res.status >= 300) throw new Error(`executor heartbeat: ${res.status} ${JSON.stringify(res.body)}`);
}

export async function claim(t: TestApp, runId: string): Promise<string> {
  await executorUp(t);
  const res = await t.http.post(`/internal/v1/runs/${runId}/claim`).set(bearer(t.config.serviceTokens.agentRuntime)).send({ workerId: 'sim', runtimeVersion: '0.1.0' });
  if (res.status !== 200) throw new Error(`claim ${runId}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.capabilityToken as string;
}

export function claimClaims(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as Record<string, unknown>;
}

export async function complete(t: TestApp, runId: string, token: string, output: Record<string, unknown>, outputSchema: string): Promise<SimResponse> {
  return t.http
    .post(`/internal/v1/runs/${runId}/complete`)
    .set(bearer(token))
    .send({ schemaVersion: '1', status: 'succeeded', output, outputSchema, handoffs: [], escalations: [], usage: usage(10) });
}

/** Claim + complete in one call; returns the completion response. */
export async function runToCompletion(t: TestApp, runId: string, output: Record<string, unknown>, outputSchema: string): Promise<SimResponse> {
  return complete(t, runId, await claim(t, runId), output, outputSchema);
}
