import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { api, unwrap } from '../../api/client';
import { ApiError } from '../../api/errors';
import { shortSha } from '../../components/AgentText';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { Markdown } from '../../components/Markdown';
import { humanize, StatusBadge } from '../../components/StatusBadge';
import { useAuth } from '../../app/auth';
import { Timeline } from './Timeline';
import { UnblockForm } from './UnblockForm';

export function TaskPage() {
  const { taskId = '' } = useParams();
  const path = { params: { path: { id: taskId } } };
  const detail = useQuery({ queryKey: ['task', taskId], queryFn: () => unwrap(api.GET('/api/v1/tasks/{id}', path)), refetchInterval: 5000 });
  const t = detail.data?.task;
  const owner = useAuth().user?.role === 'owner';
  return (
    <>
      <ErrorAlert error={detail.error} />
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
          {owner ? <UnblockForm key={t.id} task={t} /> : null}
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
          <div className="grid-2">
            <TaskPullRequest taskId={taskId} />
            <TaskQaReports taskId={taskId} />
          </div>
          <Timeline taskId={taskId} />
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

/** The task's latest pull request; a task without one answers 404, which is "None.", not an error. */
function TaskPullRequest({ taskId }: { taskId: string }) {
  const pr = useQuery({
    queryKey: ['task', taskId, 'pull-request'],
    queryFn: async () => {
      try {
        return await unwrap(api.GET('/api/v1/tasks/{id}/pull-request', { params: { path: { id: taskId } } }));
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }
    },
  });
  return (
    <section aria-labelledby="task-pr">
      <h2 id="task-pr">Pull request</h2>
      <ErrorAlert error={pr.error} />
      {pr.data ? (
        <p>
          <Link to={`/pull-requests/${pr.data.id}`}>PR #{pr.data.number}</Link> <StatusBadge status={pr.data.state} />{' '}
          <span className="muted">
            {pr.data.headBranch} at <code>{shortSha(pr.data.headSha)}</code>
          </span>
        </p>
      ) : pr.isSuccess ? (
        <p className="muted">None.</p>
      ) : null}
    </section>
  );
}

function TaskQaReports({ taskId }: { taskId: string }) {
  const qa = useQuery({
    queryKey: ['task', taskId, 'qa-reports'],
    queryFn: () => unwrap(api.GET('/api/v1/tasks/{id}/qa-reports', { params: { path: { id: taskId } } })),
  });
  const items = qa.data?.items ?? [];
  return (
    <section aria-labelledby="task-qa">
      <h2 id="task-qa">QA reports</h2>
      <ErrorAlert error={qa.error} />
      {items.length ? (
        <table aria-labelledby="task-qa">
          <thead>
            <tr>
              <th>Verdict</th>
              <th>Head</th>
              <th>Bugs</th>
              <th>When</th>
            </tr>
          </thead>
          <tbody>
            {items.map((r) => (
              <tr key={r.id}>
                <td>
                  <Link to={`/qa-reports/${r.id}`}>
                    <StatusBadge status={r.verdict} />
                  </Link>
                  {r.stale ? <span className="muted"> stale</span> : null}
                </td>
                <td>
                  <code>{shortSha(r.headSha)}</code>
                </td>
                <td>{r.bugs}</td>
                <td>{formatDateTime(r.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : qa.isSuccess ? (
        <p className="muted">None.</p>
      ) : null}
    </section>
  );
}
