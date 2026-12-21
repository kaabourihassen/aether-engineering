import type { RunDetail } from '../../api/types';
import { formatDateTime, formatDuration, formatInt } from '../../components/format';
import { Money } from '../../components/Money';
import type { RunStatusEvent } from './useRunStream';

/** Model, prompt version, tokens, cost estimate and duration of one run (M2 AC 7, the UI half). */
export function RunUsage({ run, live }: { run: RunDetail; live: RunStatusEvent | null }) {
  const calls = run.llmCallDetails;
  const models = [...new Set(calls.map((c) => c.model))];
  const inputTokens = live?.inputTokens ?? run.inputTokens;
  const outputTokens = live?.outputTokens ?? run.outputTokens;
  const costUsd = live?.costUsd ?? run.costUsd;
  const durationMs = live?.durationMs ?? run.durationMs;
  return (
    <section className="card" aria-labelledby="usage">
      <h2 id="usage">Usage</h2>
      <dl className="facts">
        <dt>Model</dt>
        <dd>{models.length ? models.join(', ') : '—'}</dd>
        <dt>Prompt version</dt>
        <dd>
          <code title={run.promptVersion.promptSha256}>
            {run.promptVersion.agentVersion} · {run.promptVersion.promptSha256.slice(0, 12)}
          </code>
        </dd>
        <dt>Tokens</dt>
        <dd>
          {formatInt(inputTokens)} in · {formatInt(outputTokens)} out · {formatInt(run.cachedTokens)} cached
        </dd>
        <dt>Cost</dt>
        <dd>
          <Money usd={costUsd} estimate />
        </dd>
        <dt>Duration</dt>
        <dd>{durationMs === null ? '—' : formatDuration(durationMs)}</dd>
        <dt>LLM calls</dt>
        <dd>{formatInt(live?.llmCalls ?? run.llmCalls)}</dd>
      </dl>
      {calls.length ? (
        <table aria-label="LLM calls">
          <thead>
            <tr>
              <th>At</th>
              <th>Model</th>
              <th>Input</th>
              <th>Output</th>
              <th>Cached</th>
              <th>Cost</th>
              <th>Latency</th>
              <th>Stop</th>
            </tr>
          </thead>
          <tbody>
            {calls.map((c, i) => (
              <tr key={i}>
                <td>{formatDateTime(c.occurredAt)}</td>
                <td>{c.model}</td>
                <td>{formatInt(c.inputTokens)}</td>
                <td>{formatInt(c.outputTokens)}</td>
                <td>{formatInt(c.cachedTokens)}</td>
                <td>
                  <Money usd={c.costUsd} />
                </td>
                <td>{formatDuration(c.latencyMs)}</td>
                <td>{c.stopReason ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </section>
  );
}
