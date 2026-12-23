import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../../api/client';
import { AgentText } from '../../components/AgentText';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { humanize, StatusBadge } from '../../components/StatusBadge';

const STATUSES = ['open', 'fixed', 'false_positive', 'accepted_risk'] as const;
const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const;
type Status = (typeof STATUSES)[number];
type Severity = (typeof SEVERITIES)[number];

/** The project's security findings, worst first; open ones by default. Triage stays on the API until M6c. */
export function SecurityTab({ projectId }: { projectId: string }) {
  const [status, setStatus] = useState<Status | ''>('open');
  const [severity, setSeverity] = useState<Severity | ''>('');
  const query = { ...(status ? { status } : {}), ...(severity ? { severity } : {}) };
  const findings = useQuery({
    queryKey: ['security-findings', projectId, query],
    queryFn: () => unwrap(api.GET('/api/v1/projects/{id}/security-findings', { params: { path: { id: projectId }, query } })),
  });
  const items = findings.data?.items ?? [];
  return (
    <>
      <div className="filters">
        <label>
          Status{' '}
          <select value={status} onChange={(e) => setStatus(e.target.value as Status | '')}>
            <option value="">All</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {humanize(s)}
              </option>
            ))}
          </select>
        </label>{' '}
        <label>
          Severity{' '}
          <select value={severity} onChange={(e) => setSeverity(e.target.value as Severity | '')}>
            <option value="">All</option>
            {SEVERITIES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
      </div>
      <ErrorAlert error={findings.error} />
      {items.length ? (
        <table aria-label="Security findings">
          <thead>
            <tr>
              <th>Severity</th>
              <th>Finding</th>
              <th>Repository</th>
              <th>Where</th>
              <th>Found by</th>
              <th>Status</th>
              <th>Found</th>
            </tr>
          </thead>
          <tbody>
            {items.map((f) => (
              <tr key={f.id}>
                <td>
                  <StatusBadge status={f.severity} label={f.severity} />
                </td>
                <td>
                  <AgentText text={f.title} />
                  {f.cwe ? <span className="muted"> {f.cwe}</span> : null}
                </td>
                <td>{f.repositoryFullName}</td>
                <td>{f.file ? <code>{f.line ? `${f.file}:${f.line}` : f.file}</code> : '—'}</td>
                <td>{f.scanner ?? 'manual'}</td>
                <td>{humanize(f.status)}</td>
                <td>{formatDateTime(f.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : findings.isSuccess ? (
        <p className="muted">No security findings.</p>
      ) : null}
    </>
  );
}
