import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { api, unwrap } from '../../api/client';
import type { AgentDetail, AgentEval } from '../../api/types';
import { useAuth } from '../../app/auth';
import { ConfirmButton } from '../../components/ConfirmButton';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { StatusBadge } from '../../components/StatusBadge';

const agentKey = (key: string) => ['agent', key] as const;

export function AgentPage() {
  const { key = '' } = useParams();
  const owner = useAuth().user?.role === 'owner';
  const qc = useQueryClient();
  const q = useQuery({ queryKey: agentKey(key), queryFn: () => unwrap(api.GET('/api/v1/agents/{key}', { params: { path: { key } } })) });
  const runs = useQuery({
    queryKey: [...agentKey(key), 'runs'],
    queryFn: () => unwrap(api.GET('/api/v1/agents/{key}/runs', { params: { path: { key }, query: { limit: 20 } } })),
  });
  const settle = (d: AgentDetail) => {
    qc.setQueryData(agentKey(key), d);
    void qc.invalidateQueries({ queryKey: ['agents'] });
  };
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => unwrap(api.PATCH('/api/v1/agents/{key}', { params: { path: { key } }, body: { enabled } })),
    onSuccess: settle,
  });
  const activate = useMutation({
    mutationFn: (version: string) => unwrap(api.POST('/api/v1/agents/{key}/versions/{version}/activate', { params: { path: { key, version } } })),
    onSuccess: settle,
  });

  const a = q.data;
  return (
    <>
      <p>
        <Link to="/agents">← Agents</Link>
      </p>
      <ErrorAlert error={q.error ?? toggle.error ?? activate.error} />
      {a ? (
        <>
          <div className="row page-head">
            <h1>
              {a.displayName} <span className="muted small">{a.key}</span>
            </h1>
            <div className="row">
              {a.enabled ? <span className="badge badge-ok">Enabled</span> : <span className="badge">Disabled</span>}
              {owner && a.enabled ? (
                <ConfirmButton label="Disable agent" confirmLabel="Confirm disable" pending={toggle.isPending} onConfirm={() => toggle.mutate(false)} />
              ) : null}
              {owner && !a.enabled ? (
                <button type="button" disabled={toggle.isPending} onClick={() => toggle.mutate(true)}>
                  Enable agent
                </button>
              ) : null}
            </div>
          </div>
          <p className="muted small">
            Role {a.roleClass} · active version {a.activeVersion} · prompt sha256 <code>{a.promptSha256.slice(0, 12)}</code>
          </p>

          <h2>Eval results</h2>
          {a.evals.length ? <Evals evals={a.evals} /> : <p className="muted">No eval results recorded for this agent.</p>}

          <h2>Versions</h2>
          <table aria-label="Versions">
            <thead>
              <tr>
                <th>Version</th>
                <th>Published</th>
                <th>State</th>
              </tr>
            </thead>
            <tbody>
              {a.versions.map((v) => (
                <tr key={v.version}>
                  <td>{v.version}</td>
                  <td>{formatDateTime(v.publishedAt)}</td>
                  <td>
                    {v.active ? (
                      <span className="badge badge-info">Active</span>
                    ) : owner ? (
                      <ConfirmButton
                        label={`Activate ${v.version}`}
                        confirmLabel="Confirm activate"
                        pending={activate.isPending}
                        onConfirm={() => activate.mutate(v.version)}
                      />
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <h2>Recent runs</h2>
          {runs.data?.items.length ? (
            <ul className="plain">
              {runs.data.items.map((r) => (
                <li key={r.id}>
                  <Link to={`/runs/${r.id}`}>{r.purpose}</Link> <StatusBadge status={r.status} /> <span className="muted small">{formatDateTime(r.queuedAt)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">No runs yet.</p>
          )}

          <h2>Prompt</h2>
          {/* Scrollable, so reachable by keyboard (axe scrollable-region-focusable, M6 AC 6). */}
          <pre className="prompt" tabIndex={0} role="region" aria-label="Prompt">
            {a.prompt}
          </pre>
          <details>
            <summary>Definition</summary>
            <pre>{JSON.stringify(a.definition, null, 2)}</pre>
          </details>
        </>
      ) : null}
    </>
  );
}

function Evals({ evals }: { evals: AgentEval[] }) {
  return (
    <table aria-label="Eval results">
      <thead>
        <tr>
          <th>Suite</th>
          <th>Version</th>
          <th>Provider</th>
          <th>Result</th>
          <th>Figures</th>
          <th>Ran</th>
        </tr>
      </thead>
      <tbody>
        {evals.map((e) => (
          <tr key={e.id}>
            <td>{e.suite}</td>
            <td>{e.version}</td>
            <td>{e.provider}</td>
            <td>{e.passed ? <span className="badge badge-ok">Passed</span> : <span className="badge badge-bad">Failed</span>}</td>
            <td className="small">
              {Object.entries(e.summary)
                .filter(([, v]) => typeof v === 'number')
                .map(([k, v]) => `${k} ${String(v)}`)
                .join(' · ')}
            </td>
            <td>{formatDateTime(e.ranAt)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
