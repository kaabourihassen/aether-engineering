import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { api, unwrap } from '../../api/client';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { Money } from '../../components/Money';
import { StatusBadge } from '../../components/StatusBadge';

export function RunsTab({ projectId }: { projectId: string }) {
  const runs = useQuery({
    queryKey: ['runs', { projectId }],
    queryFn: () => unwrap(api.GET('/api/v1/runs', { params: { query: { projectId, limit: 100 } } })),
    refetchInterval: 5000,
  });
  const items = runs.data?.items ?? [];
  return (
    <>
      <ErrorAlert error={runs.error} />
      <table aria-label="Runs">
        <thead>
          <tr>
            <th>Agent</th>
            <th>Purpose</th>
            <th>Status</th>
            <th>Cost (estimate)</th>
            <th>Started</th>
          </tr>
        </thead>
        <tbody>
          {items.map((r) => (
            <tr key={r.id}>
              <td>
                <Link to={`/runs/${r.id}`}>{r.agentKey}</Link>
              </td>
              <td>{r.purpose}</td>
              <td>
                <StatusBadge status={r.status} />
              </td>
              <td>
                <Money usd={r.costUsd} />
              </td>
              <td>{formatDateTime(r.startedAt ?? r.queuedAt)}</td>
            </tr>
          ))}
          {runs.isSuccess && items.length === 0 ? (
            <tr>
              <td colSpan={5} className="muted">
                No runs yet.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </>
  );
}
