import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { api, unwrap } from '../../api/client';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatInt } from '../../components/format';
import { Money } from '../../components/Money';

/** Org overview (doc 09 GET /overview, M6a): what needs the PO's attention, at a glance. */
export function OverviewPage() {
  const q = useQuery({ queryKey: ['overview'], queryFn: () => unwrap(api.GET('/api/v1/overview')), refetchInterval: 10_000 });
  const o = q.data;
  const active = o ? Object.values(o.activeTasksByStatus).reduce((a, n) => a + n, 0) : 0;
  const running = o ? o.runningAgents.reduce((a, r) => a + r.runs, 0) : 0;
  return (
    <>
      <h1>Overview</h1>
      <ErrorAlert error={q.error} />
      {o ? (
        <>
          <section aria-label="Key figures" className="kpis">
            <Kpi label="Projects" value={formatInt(o.projects)} />
            <Kpi label="Active tasks" value={formatInt(active)} />
            <Kpi label="Blocked" value={formatInt(o.blockedTasks.count)} />
            <Kpi label="Running agents" value={formatInt(running)} />
            <Kpi label="Pending approvals" value={<Link to="/approvals">{formatInt(o.pendingApprovals)}</Link>} />
            <Kpi label="Spend this month" value={<Money usd={o.spendMonthToDateUsd} estimate />} />
          </section>
          <div className="columns">
            <section aria-labelledby="blocked-h" className="card">
              <h2 id="blocked-h">Blocked tasks</h2>
              {o.blockedTasks.items.length ? (
                <ul className="plain">
                  {o.blockedTasks.items.map((b) => (
                    <li key={b.id}>
                      <Link to={`/tasks/${b.id}`}>
                        <strong>{b.key}</strong> · {b.title}
                      </Link>
                      {b.blockedReason ? <div className="muted small">{b.blockedReason}</div> : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">Nothing is blocked.</p>
              )}
            </section>
            <section aria-labelledby="active-h" className="card">
              <h2 id="active-h">Active tasks by status</h2>
              <table aria-labelledby="active-h">
                <tbody>
                  {Object.entries(o.activeTasksByStatus)
                    .sort(([a], [b]) => a.localeCompare(b))
                    .map(([status, n]) => (
                      <tr key={status}>
                        <th scope="row">{status}</th>
                        <td>{formatInt(n)}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </section>
            <section aria-labelledby="running-h" className="card">
              <h2 id="running-h">Running agents</h2>
              {o.runningAgents.length ? (
                <ul className="plain">
                  {o.runningAgents.map((r) => (
                    <li key={r.agentKey}>
                      <Link to={`/agents/${r.agentKey}`}>{r.agentKey}</Link> · {r.runs}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">No agent is running.</p>
              )}
            </section>
          </div>
        </>
      ) : null}
    </>
  );
}

function Kpi({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="kpi card">
      <span className="muted">{label}</span>
      <strong>{value}</strong>
    </div>
  );
}
