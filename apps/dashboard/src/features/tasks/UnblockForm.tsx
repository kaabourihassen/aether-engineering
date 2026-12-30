import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { api, unwrap } from '../../api/client';
import type { BoardItem } from '../../api/types';
import { ErrorAlert } from '../../components/ErrorAlert';
import { humanize } from '../../components/StatusBadge';

const REASON_MAX = 2000;

type Task = Pick<BoardItem, 'id' | 'status' | 'statusBeforeBlock' | 'blockedReason' | 'version'>;

/**
 * IN-132: the owner sends a blocked task back to the status it had (T22). For a task blocked mid-implementation that
 * starts a new run. The task's version goes in If-Match, so a task that changed meanwhile is refused, not overwritten.
 */
const AFTER_PR: readonly string[] = ['PR_OPEN', 'IN_REVIEW', 'REVIEW_APPROVED', 'QA_IN_PROGRESS', 'QA_FAILED', 'QA_PASSED', 'AWAITING_HUMAN_APPROVAL'];

export function UnblockForm({ task }: { task: Task }) {
  const [reason, setReason] = useState('');
  const [restored, setRestored] = useState<string | null>(null);
  const [sentBack, setSentBack] = useState(false);
  const inFlight = useRef(false);
  const qc = useQueryClient();
  const unblock = useMutation({
    mutationFn: (to: NonNullable<Task['statusBeforeBlock']> | 'CHANGES_REQUESTED') =>
      unwrap(
        api.POST('/api/v1/tasks/{id}/transitions', {
          params: { path: { id: task.id } },
          headers: { 'if-match': `"${task.version}"` },
          body: reason.trim() ? { to, reason: reason.trim() } : { to },
        }),
      ),
    onSuccess: async (updated, to) => {
      setSentBack(to === 'CHANGES_REQUESTED' && task.statusBeforeBlock !== 'CHANGES_REQUESTED');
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
        {sentBack ? `Sent back: the task is ${humanize(restored)}.` : `Unblocked: the task is ${humanize(restored)} again.`}
      </p>
    );
  }
  const to = task.statusBeforeBlock;
  if (task.status !== 'BLOCKED' || !to) return null;
  const run = (target: typeof to | 'CHANGES_REQUESTED' = to) => {
    if (inFlight.current) return;
    inFlight.current = true;
    unblock.mutate(target);
  };
  // IN-159: a task blocked after its PR (not an escalation or a budget stop) can go back to the developer instead.
  const canSendBack = AFTER_PR.includes(to) && task.blockedReason !== 'ESCALATED' && task.blockedReason !== 'BUDGET_EXCEEDED';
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
        <button type="button" disabled={unblock.isPending} onClick={() => run()}>
          Unblock
        </button>
        {canSendBack ? (
          <button type="button" disabled={unblock.isPending || !reason.trim()} onClick={() => run('CHANGES_REQUESTED')}>
            Send back to the developer
          </button>
        ) : null}
      </div>
    </form>
  );
}
