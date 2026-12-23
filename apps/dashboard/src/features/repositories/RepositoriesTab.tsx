import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { api, unwrap } from '../../api/client';
import { ApiError } from '../../api/errors';
import type { Repository } from '../../api/types';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { StatusBadge } from '../../components/StatusBadge';

type Action = 'enable' | 'disable' | 'verify';

/** A refused enable (IN-75): the server's reasons and the override approval it opened for the PO to decide. */
function GuardRefusal({ error }: { error: unknown }) {
  if (!(error instanceof ApiError) || error.code !== 'GUARD_FAILED') return <ErrorAlert error={error} />;
  const reasons = Array.isArray(error.extra.reasons) ? error.extra.reasons.filter((r): r is string => typeof r === 'string') : [];
  const approvalId = typeof error.extra.approvalId === 'string' ? error.extra.approvalId : null;
  return (
    <div role="alert" className="alert">
      {error.display}
      {reasons.length ? (
        <ul>
          {reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      ) : null}
      {approvalId ? <Link to={`/approvals/${approvalId}`}>Decide the override approval</Link> : null}
    </div>
  );
}

/** The project's repositories (doc 09): enablement behind the branch-protection gate, and its last check. */
export function RepositoriesTab({ projectId }: { projectId: string }) {
  const qc = useQueryClient();
  const key = ['repositories', projectId];
  const repos = useQuery({ queryKey: key, queryFn: () => unwrap(api.GET('/api/v1/projects/{id}/repositories', { params: { path: { id: projectId } } })) });
  const act = useMutation({
    mutationFn: ({ repo, action }: { repo: Repository; action: Action }) => {
      const params = { params: { path: { id: repo.id } }, body: {} };
      if (action === 'enable') return unwrap(api.POST('/api/v1/repositories/{id}/enable', params));
      if (action === 'disable') return unwrap(api.POST('/api/v1/repositories/{id}/disable', params));
      return unwrap(api.POST('/api/v1/repositories/{id}/verify', params));
    },
    onSettled: () => qc.invalidateQueries({ queryKey: key }),
  });
  const items = repos.data?.items ?? [];
  return (
    <>
      <ErrorAlert error={repos.error} />
      <GuardRefusal error={act.error} />
      {items.length ? (
        <table aria-label="Repositories">
          <thead>
            <tr>
              <th>Repository</th>
              <th>Source</th>
              <th>Default branch</th>
              <th>State</th>
              <th>Branch protection</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {items.map((r) => (
              <tr key={r.id}>
                <td>{r.fullName}</td>
                <td>{r.source === 'github' ? 'GitHub' : 'Local'}</td>
                <td>
                  <code>{r.defaultBranch}</code>
                </td>
                <td>
                  <StatusBadge status={r.enabled ? 'active' : 'paused'} label={r.enabled ? 'Enabled' : 'Disabled'} />
                </td>
                <td>
                  {r.protection ? (
                    <>
                      {r.protection.protected ? 'Protected' : 'Not protected'}
                      <span className="muted"> · checked {formatDateTime(r.protection.checkedAt)}</span>
                      {r.protection.findings.length ? (
                        <ul>
                          {r.protection.findings.map((f) => (
                            <li key={f}>{f}</li>
                          ))}
                        </ul>
                      ) : null}
                    </>
                  ) : (
                    <span className="muted">{r.source === 'github' ? 'Not checked yet' : 'Not applicable'}</span>
                  )}
                </td>
                <td className="row">
                  {r.enabled ? (
                    <button type="button" disabled={act.isPending} aria-label={`Disable ${r.fullName}`} onClick={() => act.mutate({ repo: r, action: 'disable' })}>
                      Disable
                    </button>
                  ) : (
                    <button type="button" disabled={act.isPending} aria-label={`Enable ${r.fullName}`} onClick={() => act.mutate({ repo: r, action: 'enable' })}>
                      Enable
                    </button>
                  )}
                  {r.source === 'github' ? (
                    <button type="button" disabled={act.isPending} aria-label={`Verify ${r.fullName}`} onClick={() => act.mutate({ repo: r, action: 'verify' })}>
                      Verify
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : repos.isSuccess ? (
        <p className="muted">No repositories connected.</p>
      ) : null}
    </>
  );
}
