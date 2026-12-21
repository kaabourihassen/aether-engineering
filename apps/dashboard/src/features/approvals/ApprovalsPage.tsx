import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, unwrap } from '../../api/client';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { StatusBadge } from '../../components/StatusBadge';
import { KIND_LABEL } from './kinds';

export function ApprovalsPage() {
  const [all, setAll] = useState(false);
  const status = all ? undefined : ('pending' as const);
  const approvals = useQuery({
    queryKey: ['approvals', { status }],
    queryFn: () => unwrap(api.GET('/api/v1/approvals', { params: { query: status ? { status } : {} } })),
    refetchInterval: 5000,
  });
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => unwrap(api.GET('/api/v1/projects')) });
  const projectKey = new Map((projects.data?.items ?? []).map((p) => [p.id, p.key]));
  const items = approvals.data?.items ?? [];
  return (
    <>
      <div className="row page-head">
        <h1>Approvals</h1>
        <label className="inline">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Include decided
        </label>
      </div>
      <ErrorAlert error={approvals.error} />
      <table aria-label="Approvals">
        <thead>
          <tr>
            <th>Kind</th>
            <th>Summary</th>
            <th>Project</th>
            <th>Requested</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {items.map((a) => (
            <tr key={a.id}>
              <td>{KIND_LABEL[a.kind]}</td>
              <td>
                <Link to={`/approvals/${a.id}`}>{a.summary}</Link>
              </td>
              <td>{projectKey.get(a.projectId) ?? '…'}</td>
              <td>{formatDateTime(a.createdAt)}</td>
              <td>
                <StatusBadge status={a.status} />
              </td>
            </tr>
          ))}
          {approvals.isSuccess && items.length === 0 ? (
            <tr>
              <td colSpan={5} className="muted">
                {all ? 'No approvals yet.' : 'Nothing waits for your decision.'}
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </>
  );
}
