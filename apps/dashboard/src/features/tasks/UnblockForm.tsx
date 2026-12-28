import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { api, unwrap } from '../../api/client';
import type { BoardItem } from '../../api/types';
import { ErrorAlert } from '../../components/ErrorAlert';
import { humanize } from '../../components/StatusBadge';

const REASON_MAX = 2000;

type Task = Pick<BoardItem, 'id' | 'status' | 'statusBeforeBlock' | 'version'>;

/**
 * IN-132: the owner sends a blocked task back to the status it had (T22). For a task blocked mid-implementation that
 * starts a new run. The task's version goes in If-Match, so a task that changed meanwhile is refused, not overwritten.
 */
export function UnblockForm({ task }: { task: Task }) {
  const [reason, setReason] = useState('');
  const [restored, setRestored] = useState<string | null>(null);
  const inFlight = useRef(false);
  const qc = useQueryClient();
  const unblock = useMutation({
    mutationFn: (to: NonNullable<Task['statusBeforeBlock']>) =>
      unwrap(
        api.POST('/api/v1/tasks/{id}/transitions', {
          params: { path: { id: task.id } },
          headers: { 'if-match': `"${task.version}"` },
          body: reason.trim() ? { to, reason: reason.trim() } : { to },
        }),
      ),
    onSuccess: async (updated) => {
      setRestored(updated.status);
      await qc.invalidateQueries({ queryKey: ['task', task.id] });
    },
    onSettled: () => {
      inFlight.current = false;
    },
  });

  if (restored) {
    return (
      <p role="status" className="card">
        Unblocked: the task is {humanize(restored)} again.
      </p>
    );
  }
  const to = task.statusBeforeBlock;
  if (task.status !== 'BLOCKED' || !to) return null;
  const run = () => {
    if (inFlight.current) return;
    inFlight.current = true;
    unblock.mutate(to);
  };
  return (
    <form className="card form" aria-label="Unblock task" onSubmit={(e) => e.preventDefault()}>
      <h2>Unblock task</h2>
      <p>
        Sends the task back to {humanize(to)}.{to === 'IN_PROGRESS' ? ' A new run starts.' : ''}
      </p>
      <label>
        Why unblock it?
        <textarea className="note" value={reason} maxLength={REASON_MAX} onChange={(e) => setReason(e.target.value)} />
      </label>
      <ErrorAlert error={unblock.error} />
      <div className="row">
        <button type="button" disabled={unblock.isPending} onClick={run}>
          Unblock
        </button>
      </div>
    </form>
  );
}
