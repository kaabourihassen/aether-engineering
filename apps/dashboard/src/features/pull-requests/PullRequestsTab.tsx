import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { api, unwrap } from '../../api/client';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { StatusBadge } from '../../components/StatusBadge';

const Outcome = ({ value }: { value: string | null }) =>
  value === null ? <span className="muted">—</span> : value === 'not_required' ? <span className="muted">Not required</span> : <StatusBadge status={value} />;

export function PullRequestsTab({ projectId }: { projectId: string }) {
  const prs = useQuery({
    queryKey: ['pull-requests', projectId],
    queryFn: () => unwrap(api.GET('/api/v1/projects/{id}/pull-requests', { params: { path: { id: projectId } } })),
    refetchInterval: 10_000,
  });
  const items = prs.data?.items ?? [];
  return (
    <>
      <ErrorAlert error={prs.error} />
      {items.length ? (
        <table aria-label="Pull requests">
          <thead>
            <tr>
              <th>Pull request</th>
              <th>Task</th>
              <th>State</th>
              <th>Review</th>
              <th>Security</th>
              <th>QA</th>
              <th>Updated</th>
            </tr>
          </thead>
          <tbody>
            {items.map((p) => (
              <tr key={p.id}>
                <td>
                  <Link to={`/pull-requests/${p.id}`}>PR #{p.number}</Link>
                </td>
                <td>
                  <Link to={`/tasks/${p.task.id}`}>
                    {p.task.key} {p.task.title}
                  </Link>
                </td>
                <td>
                  <StatusBadge status={p.state} />
                </td>
                <td>
                  <Outcome value={p.status.review} />
                </td>
                <td>
                  <Outcome value={p.status.security} />
                </td>
                <td>
                  <Outcome value={p.status.qa} />
                </td>
                <td>{formatDateTime(p.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : prs.isSuccess ? (
        <p className="muted">No pull requests yet.</p>
      ) : null}
    </>
  );
}
