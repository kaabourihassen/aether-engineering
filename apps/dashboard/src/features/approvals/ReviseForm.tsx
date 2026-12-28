import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { api, unwrap } from '../../api/client';
import { ErrorAlert } from '../../components/ErrorAlert';

const NOTE_MAX = 2000;

/**
 * IN-128: an approved ADR that is still in force can be revised. The note goes to the Tech Lead, whose replacement
 * (and the task changes it needs) comes back as a new approval. One request per click, whatever the clicks.
 */
export function ReviseForm({ approvalId }: { approvalId: string }) {
  const [note, setNote] = useState('');
  const [noteMissing, setNoteMissing] = useState(false);
  const inFlight = useRef(false);
  const qc = useQueryClient();
  const revise = useMutation({
    mutationFn: () => unwrap(api.POST('/api/v1/approvals/{id}/revise', { params: { path: { id: approvalId } }, body: { note: note.trim() } })),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['approvals'] });
    },
    onSettled: () => {
      inFlight.current = false;
    },
  });

  if (revise.isSuccess) {
    return (
      <p role="status" className="card">
        The Tech Lead is revising this decision. Its proposal, with the task changes it needs, will appear in Approvals.
      </p>
    );
  }
  const run = () => {
    if (inFlight.current) return;
    if (!note.trim()) {
      setNoteMissing(true);
      return;
    }
    inFlight.current = true;
    revise.mutate();
  };
  return (
    <form className="card form" aria-label="Revise this decision" onSubmit={(e) => e.preventDefault()}>
      <h2>Revise this decision</h2>
      <p>The Tech Lead writes a replacement and rewrites the tasks that have not started. You approve it before anything changes.</p>
      <label>
        What should change?
        <textarea
          className="note"
          value={note}
          maxLength={NOTE_MAX}
          onChange={(e) => {
            setNote(e.target.value);
            setNoteMissing(false);
          }}
        />
      </label>
      {noteMissing ? <p className="field-error">Say what should change: the Tech Lead revises from your note.</p> : null}
      <ErrorAlert error={revise.error} />
      <div className="row">
        <button type="button" disabled={revise.isPending} onClick={run}>
          Ask the Tech Lead to revise
        </button>
      </div>
    </form>
  );
}
