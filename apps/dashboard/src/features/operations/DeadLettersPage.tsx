import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { Link } from 'react-router';
import { api, unwrap } from '../../api/client';
import type { DeadLetter } from '../../api/types';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { humanize } from '../../components/StatusBadge';

const STATUSES = ['open', 'resolved', 'all'] as const;
type Status = (typeof STATUSES)[number];

/** Resolving needs a note: the audit trail says why a failed job was set aside. */
function ResolveForm({ letter, onDone }: { letter: DeadLetter; onDone: () => void }) {
  const id = useId();
  const [note, setNote] = useState('');
  const resolve = useMutation({
    mutationFn: () => unwrap(api.POST('/api/v1/dead-letters/{id}/resolve', { params: { path: { id: letter.id } }, body: { note: note.trim() } })),
    onSuccess: onDone,
  });
  return (
    <form
      className="row"
      onSubmit={(e) => {
        e.preventDefault();
        if (note.trim()) resolve.mutate();
      }}
    >
      <label htmlFor={id} className="visually-hidden">
        Resolution note
      </label>
      <input id={id} value={note} maxLength={2000} placeholder="Why it can be set aside" onChange={(e) => setNote(e.target.value)} />
      <button type="submit" disabled={resolve.isPending}>
        Resolve
      </button>
      <ErrorAlert error={resolve.error} />
    </form>
  );
}

/** Doc 09 DLQ management: jobs that exhausted their retries; the owner retries or resolves each. */
export function DeadLettersPage() {
  const qc = useQueryClient();
  const [status, setStatus] = useState<Status>('open');
  const letters = useQuery({ queryKey: ['dead-letters', status], queryFn: () => unwrap(api.GET('/api/v1/dead-letters', { params: { query: { status } } })) });
  const refresh = () => qc.invalidateQueries({ queryKey: ['dead-letters'] });
  const retry = useMutation({
    mutationFn: (id: string) => unwrap(api.POST('/api/v1/dead-letters/{id}/retry', { params: { path: { id } }, body: {} })),
    onSettled: refresh,
  });
  const items = letters.data?.items ?? [];
  return (
    <>
      <h1>Dead letters</h1>
      <p className="muted">Jobs that failed every retry. Retrying starts a new attempt; a task&apos;s run is handled on its task instead.</p>
      <div className="filters">
        <label>
          Show{' '}
          <select value={status} onChange={(e) => setStatus(e.target.value as Status)}>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {humanize(s)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <ErrorAlert error={letters.error ?? retry.error} />
      {items.length ? (
        <table aria-label="Dead letters">
          <thead>
            <tr>
              <th>Failed</th>
              <th>Job</th>
              <th>Error</th>
              <th>Attempts</th>
              <th>Outcome</th>
            </tr>
          </thead>
          <tbody>
            {items.map((l) => (
              <tr key={l.id}>
                <td>{formatDateTime(l.createdAt)}</td>
                <td>
                  {l.run ? <Link to={`/runs/${l.run.id}`}>{l.run.agentKey}</Link> : <code>{l.jobId}</code>}
                  <span className="muted"> {l.queue}</span>
                  {l.run?.taskId ? (
                    <>
                      {' '}
                      <Link to={`/tasks/${l.run.taskId}`}>Task</Link>
                    </>
                  ) : null}
                </td>
                <td>{l.error}</td>
                <td>{l.attempts}</td>
                <td>
                  {l.resolvedAt ? (
                    <>
                      {l.resolution} <span className="muted">{formatDateTime(l.resolvedAt)}</span>
                    </>
                  ) : (
                    <div className="row">
                      {!l.run?.taskId ? (
                        <button type="button" disabled={retry.isPending} onClick={() => retry.mutate(l.id)}>
                          Retry
                        </button>
                      ) : null}
                      <ResolveForm letter={l} onDone={() => void refresh()} />
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : letters.isSuccess ? (
        <p className="muted">No dead letters.</p>
      ) : null}
    </>
  );
}
