import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { api, unwrap } from '../../api/client';
import { actorLabel } from '../../components/actor';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { Markdown } from '../../components/Markdown';
import { humanize, StatusBadge } from '../../components/StatusBadge';

export function TaskPage() {
  const { taskId = '' } = useParams();
  const path = { params: { path: { id: taskId } } };
  const detail = useQuery({ queryKey: ['task', taskId], queryFn: () => unwrap(api.GET('/api/v1/tasks/{id}', path)), refetchInterval: 5000 });
  const history = useQuery({ queryKey: ['task', taskId, 'transitions'], queryFn: () => unwrap(api.GET('/api/v1/tasks/{id}/transitions', path)) });
  const t = detail.data?.task;
  return (
    <>
      <ErrorAlert error={detail.error ?? history.error} />
      {t ? (
        <>
          <p className="muted">
            <Link to={`/projects/${t.projectId}/board`}>Board</Link> · {humanize(t.kind)}
          </p>
          <h1>
            <span className="muted">{t.key}</span> {t.title}
          </h1>
          <dl className="facts">
            <dt>Status</dt>
            <dd>
              <StatusBadge status={t.status} />
              {t.blockedReason ? <span className="muted"> {t.blockedReason}</span> : null}
            </dd>
            <dt>Priority</dt>
            <dd>{t.priority}</dd>
            <dt>Role</dt>
            <dd>{t.requiredRole ?? '—'}</dd>
            <dt>Updated</dt>
            <dd>{formatDateTime(t.updatedAt)}</dd>
          </dl>
          {t.description ? (
            <section aria-label="Description" className="card">
              <Markdown source={t.description} />
            </section>
          ) : null}
          <h2>Acceptance criteria</h2>
          {detail.data?.criteria.length ? (
            <ul className="criteria">
              {detail.data.criteria.map((c) => (
                <li key={c.id}>
                  <strong>{c.ref}</strong> <span>{c.text}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">None.</p>
          )}
          <div className="grid-2">
            <TaskLinks title="Depends on" tasks={detail.data?.dependsOn ?? []} />
            <TaskLinks title="Blocks" tasks={detail.data?.dependents ?? []} />
          </div>
          <h2 id="history">History</h2>
          <table aria-labelledby="history">
            <thead>
              <tr>
                <th>When</th>
                <th>Change</th>
                <th>By</th>
                <th>Reason</th>
              </tr>
            </thead>
            <tbody>
              {(history.data?.items ?? []).map((h) => (
                <tr key={h.id}>
                  <td>{formatDateTime(h.occurredAt)}</td>
                  <td>
                    {humanize(h.fromStatus)} → {humanize(h.toStatus)}
                  </td>
                  <td>{actorLabel(h.actor)}</td>
                  <td>{h.reason ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
    </>
  );
}

function TaskLinks({ title, tasks }: { title: string; tasks: { id: string; key: string; title: string; status: string }[] }) {
  return (
    <section aria-label={title}>
      <h2>{title}</h2>
      {tasks.length ? (
        <ul>
          {tasks.map((d) => (
            <li key={d.id}>
              <Link to={`/tasks/${d.id}`}>
                {d.key} {d.title}
              </Link>{' '}
              <StatusBadge status={d.status} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">None.</p>
      )}
    </section>
  );
}
