import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router';
import { api, unwrap } from '../../api/client';
import type { CostMetrics } from '../../api/types';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDuration, formatInt } from '../../components/format';
import { Money } from '../../components/Money';
import { percent } from '../agents/format';

type GroupBy = CostMetrics['groupBy'];
const GROUPS: { value: GroupBy; label: string }[] = [
  { value: 'day', label: 'Day' },
  { value: 'project', label: 'Project' },
  { value: 'agent', label: 'Agent' },
  { value: 'model', label: 'Model' },
];
const isGroup = (v: string | null): v is GroupBy => GROUPS.some((g) => g.value === v);

/** Spend from llm_calls over a half-open UTC day range (IN-115). The range lives in the URL, so a view can be shared. */
export function CostsPage() {
  const [params, setParams] = useSearchParams();
  const raw = params.get('groupBy');
  const groupBy: GroupBy = isGroup(raw) ? raw : 'day';
  const from = params.get('from') ?? undefined;
  const to = params.get('to') ?? undefined;
  const range = { ...(from ? { from } : {}), ...(to ? { to } : {}) };
  const costs = useQuery({
    queryKey: ['metrics', 'costs', groupBy, from, to],
    queryFn: () => unwrap(api.GET('/api/v1/metrics/costs', { params: { query: { ...range, groupBy } } })),
    placeholderData: keepPreviousData,
  });
  const agents = useQuery({
    queryKey: ['metrics', 'agents', from, to],
    queryFn: () => unwrap(api.GET('/api/v1/metrics/agents', { params: { query: range } })),
    placeholderData: keepPreviousData,
  });
  const c = costs.data;
  const set = (k: string, v: string) =>
    setParams((p) => {
      const n = new URLSearchParams(p);
      // Editing one bound pins the other as shown, so the range never jumps to a span the user did not see.
      if ((k === 'from' || k === 'to') && c) {
        if (!n.get('from')) n.set('from', c.from);
        if (!n.get('to')) n.set('to', c.to);
      }
      if (v) n.set(k, v);
      else n.delete(k);
      return n;
    });

  return (
    <>
      <h1>Costs</h1>
      <p className="muted small">Estimates from the model price table, by the time of each LLM call (UTC). The end date is not included.</p>
      <div className="row filters">
        <label className="field">
          From
          <input type="date" value={from ?? c?.from ?? ''} onChange={(e) => set('from', e.target.value)} />
        </label>
        <label className="field">
          To
          <input type="date" value={to ?? c?.to ?? ''} onChange={(e) => set('to', e.target.value)} />
        </label>
        <label className="field">
          Group by
          <select value={groupBy} onChange={(e) => set('groupBy', e.target.value)}>
            {GROUPS.map((g) => (
              <option key={g.value} value={g.value}>
                {g.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <ErrorAlert error={costs.error ?? agents.error} />
      {c ? (
        c.groups.length ? (
          <table aria-label="Spend">
            <thead>
              <tr>
                <th>{GROUPS.find((g) => g.value === c.groupBy)?.label ?? 'Group'}</th>
                <th>Cost</th>
                <th>LLM calls</th>
                <th>Input tokens</th>
                <th>Output tokens</th>
              </tr>
            </thead>
            <tbody>
              {c.groups.map((g) => (
                <tr key={g.key ?? '(none)'}>
                  <td>{c.groupBy === 'project' && g.key ? <Link to={`/projects/${g.key}`}>{g.label}</Link> : c.groupBy === 'agent' && g.key ? <Link to={`/agents/${g.key}`}>{g.label}</Link> : g.label}</td>
                  <td>
                    <Money usd={g.costUsd} />
                  </td>
                  <td>{formatInt(g.llmCalls)}</td>
                  <td>{formatInt(g.inputTokens)}</td>
                  <td>{formatInt(g.outputTokens)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">Total</th>
                <td>
                  <Money usd={c.totalUsd} />
                </td>
                <td>{formatInt(c.llmCalls)}</td>
                <td>{formatInt(c.inputTokens)}</td>
                <td>{formatInt(c.outputTokens)}</td>
              </tr>
            </tfoot>
          </table>
        ) : (
          <p className="muted">No spend in this period.</p>
        )
      ) : null}

      <h2>By agent</h2>
      {agents.data?.items.length ? (
        <table aria-label="Agents">
          <thead>
            <tr>
              <th>Agent</th>
              <th>Runs</th>
              <th>Succeeded</th>
              <th>Failed</th>
              <th>Success rate</th>
              <th>Average duration</th>
              <th>Cost</th>
            </tr>
          </thead>
          <tbody>
            {agents.data.items.map((a) => (
              <tr key={a.agentKey}>
                <td>
                  <Link to={`/agents/${a.agentKey}`}>{a.agentKey}</Link>
                </td>
                <td>{formatInt(a.runs)}</td>
                <td>{formatInt(a.succeeded)}</td>
                <td>{formatInt(a.failed)}</td>
                <td>{percent(a.successRate)}</td>
                <td>{a.avgDurationMs === null ? '—' : formatDuration(a.avgDurationMs)}</td>
                <td>
                  <Money usd={a.costUsd} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : agents.data ? (
        <p className="muted">No runs in this period.</p>
      ) : null}
    </>
  );
}
