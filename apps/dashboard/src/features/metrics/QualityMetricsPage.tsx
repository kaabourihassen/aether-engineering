import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, unwrap } from '../../api/client';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDuration, formatInt } from '../../components/format';
import { Money } from '../../components/Money';
import { percent } from '../agents/format';

function Stat({ label, value, detail }: { label: string; value: ReactNode; detail?: ReactNode }) {
  return (
    <div className="kpi">
      <dt>{label}</dt>
      <dd>
        <strong>{value}</strong>
        {detail ? <span className="muted small"> {detail}</span> : null}
      </dd>
    </div>
  );
}

/**
 * M7c (M7 AC 4): the platform's quality at a glance — task completion, review rejection, security block and QA failure
 * rates, execution time, token usage, blocked tasks, agent success rate and cost per project — each computed by the
 * control plane from the database over the same half-open UTC day range (IN-115), kept in the URL.
 */
export function QualityMetricsPage() {
  const [params, setParams] = useSearchParams();
  const from = params.get('from') ?? undefined;
  const to = params.get('to') ?? undefined;
  const range = { ...(from ? { from } : {}), ...(to ? { to } : {}) };
  const quality = useQuery({
    queryKey: ['metrics', 'quality', from, to],
    queryFn: () => unwrap(api.GET('/api/v1/metrics/quality', { params: { query: range } })),
    placeholderData: keepPreviousData,
  });
  const agents = useQuery({
    queryKey: ['metrics', 'agents', from, to],
    queryFn: () => unwrap(api.GET('/api/v1/metrics/agents', { params: { query: range } })),
    placeholderData: keepPreviousData,
  });
  const projects = useQuery({
    queryKey: ['metrics', 'costs', 'project', from, to],
    queryFn: () => unwrap(api.GET('/api/v1/metrics/costs', { params: { query: { ...range, groupBy: 'project' } } })),
    placeholderData: keepPreviousData,
  });
  const q = quality.data;
  const set = (k: 'from' | 'to', v: string) =>
    setParams((p) => {
      const n = new URLSearchParams(p);
      if (q) {
        if (!n.get('from')) n.set('from', q.from);
        if (!n.get('to')) n.set('to', q.to);
      }
      if (v) n.set(k, v);
      else n.delete(k);
      return n;
    });

  return (
    <>
      <h1>Quality metrics</h1>
      <p className="muted small">Computed from the platform&apos;s records over the period (UTC); the end date is not included. Blocked tasks are counted now.</p>
      <div className="row filters">
        <label className="field">
          From
          <input type="date" value={from ?? q?.from ?? ''} onChange={(e) => set('from', e.target.value)} />
        </label>
        <label className="field">
          To
          <input type="date" value={to ?? q?.to ?? ''} onChange={(e) => set('to', e.target.value)} />
        </label>
      </div>
      <ErrorAlert error={quality.error ?? agents.error ?? projects.error} />
      {q ? (
        <dl className="kpis">
          <Stat label="Task completion rate" value={percent(q.tasks.completionRate)} detail={`${formatInt(q.tasks.done)} of ${formatInt(q.tasks.finished)} finished tasks done`} />
          <Stat label="Review rejection rate" value={percent(q.codeReviews.rejectionRate)} detail={`${formatInt(q.codeReviews.rejected)} of ${formatInt(q.codeReviews.total)} code reviews`} />
          <Stat label="Security block rate" value={percent(q.securityReviews.blockRate)} detail={`${formatInt(q.securityReviews.blocked)} of ${formatInt(q.securityReviews.total)} security reviews`} />
          <Stat label="QA failure rate" value={percent(q.qa.failureRate)} detail={`${formatInt(q.qa.failed)} of ${formatInt(q.qa.total)} QA reports`} />
          <Stat label="Average execution time" value={q.runs.avgDurationMs === null ? '—' : formatDuration(q.runs.avgDurationMs)} detail={`${formatInt(q.runs.finished)} runs`} />
          <Stat label="Token usage" value={`${formatInt(q.tokens.input)} in`} detail={`${formatInt(q.tokens.output)} out`} />
          <Stat label="Blocked tasks" value={formatInt(q.blockedTasks)} />
        </dl>
      ) : null}

      <h2>Agent success rate</h2>
      {agents.data?.items.length ? (
        <table aria-label="Agent success rate">
          <thead>
            <tr>
              <th>Agent</th>
              <th>Runs</th>
              <th>Succeeded</th>
              <th>Failed</th>
              <th>Success rate</th>
              <th>Average duration</th>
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
              </tr>
            ))}
          </tbody>
        </table>
      ) : agents.data ? (
        <p className="muted">No runs in this period.</p>
      ) : null}

      <h2>Cost per project</h2>
      {projects.data?.groups.length ? (
        <table aria-label="Cost per project">
          <thead>
            <tr>
              <th>Project</th>
              <th>Cost</th>
              <th>LLM calls</th>
            </tr>
          </thead>
          <tbody>
            {projects.data.groups.map((g) => (
              <tr key={g.key ?? '(none)'}>
                <td>{g.key ? <Link to={`/projects/${g.key}`}>{g.label}</Link> : g.label}</td>
                <td>
                  <Money usd={g.costUsd} />
                </td>
                <td>{formatInt(g.llmCalls)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : projects.data ? (
        <p className="muted">No spend in this period.</p>
      ) : null}
    </>
  );
}
