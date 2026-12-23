import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { api, unwrap } from '../../api/client';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatInt } from '../../components/format';
import { percent } from './format';

export function AgentsPage() {
  const q = useQuery({ queryKey: ['agents'], queryFn: () => unwrap(api.GET('/api/v1/agents')) });
  return (
    <>
      <h1>Agents</h1>
      <ErrorAlert error={q.error} />
      {q.data ? (
        <table>
          <thead>
            <tr>
              <th>Agent</th>
              <th>Role</th>
              <th>Version</th>
              <th>State</th>
              <th>Runs (7 days)</th>
              <th>Success (7 days)</th>
            </tr>
          </thead>
          <tbody>
            {q.data.items.map((a) => (
              <tr key={a.key}>
                <td>
                  <Link to={`/agents/${a.key}`}>{a.displayName}</Link>
                </td>
                <td>{a.roleClass}</td>
                <td>{a.activeVersion}</td>
                <td>{a.enabled ? <span className="badge badge-ok">Enabled</span> : <span className="badge">Disabled</span>}</td>
                <td>{formatInt(a.runs7d)}</td>
                <td>{percent(a.successRate7d)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </>
  );
}
