import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { api, unwrap } from '../../api/client';
import { ConfirmButton } from '../../components/ConfirmButton';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { StatusBadge } from '../../components/StatusBadge';
import { RunEvents } from './RunEvents';
import { RunUsage } from './RunUsage';
import { runKey, TERMINAL } from './status';
import { useRunStream } from './useRunStream';

export function RunPage() {
  const { runId = '' } = useParams();
  const qc = useQueryClient();
  const detail = useQuery({
    queryKey: runKey(runId),
    queryFn: () => unwrap(api.GET('/api/v1/runs/{id}', { params: { path: { id: runId } } })),
  });
  // A terminal status from the stream refreshes the detail (final usage, per-call rows, output).
  const stream = useRunStream(runId, (s) => {
    if (TERMINAL.has(s.status)) void qc.invalidateQueries({ queryKey: runKey(runId) });
  });
  const cancel = useMutation({
    mutationFn: () => unwrap(api.POST('/api/v1/runs/{id}/cancel', { params: { path: { id: runId } } })),
    onSettled: () => qc.invalidateQueries({ queryKey: runKey(runId) }),
  });

  const run = detail.data;
  const status = stream.status && !(run && TERMINAL.has(run.status)) ? stream.status.status : run?.status;
  return (
    <>
      <ErrorAlert error={detail.error} />
      {run && status ? (
        <>
          <p>
            <Link to={`/projects/${run.projectId}/runs`}>All runs of this project</Link>
          </p>
          <div className="row page-head">
            <h1>
              {run.agentKey} <span className="muted">{run.purpose}</span>
            </h1>
            <StatusBadge status={status} />
            {stream.connected ? <span className="badge badge-info">Live</span> : null}
            {!TERMINAL.has(status) ? <ConfirmButton label="Cancel run" confirmLabel="Confirm cancel" keepLabel="Keep running" pending={cancel.isPending} onConfirm={() => cancel.mutate()} /> : null}
          </div>
          <ErrorAlert error={cancel.error} />
          <dl className="facts">
            <dt>Attempt</dt>
            <dd>
              {run.attempt} of {run.maxAttempts}
            </dd>
            <dt>Output</dt>
            <dd>{run.outputSchema}</dd>
            <dt>Queued</dt>
            <dd>{formatDateTime(run.queuedAt)}</dd>
            <dt>Started</dt>
            <dd>{formatDateTime(run.startedAt)}</dd>
            <dt>Finished</dt>
            <dd>{formatDateTime(run.finishedAt)}</dd>
            {run.taskId ? (
              <>
                <dt>Task</dt>
                <dd>
                  <Link to={`/tasks/${run.taskId}`}>Open task</Link>
                </dd>
              </>
            ) : null}
          </dl>
          <RunUsage run={run} live={stream.status} />
          <RunEvents events={stream.events} hidden={stream.hidden} />
        </>
      ) : null}
    </>
  );
}
