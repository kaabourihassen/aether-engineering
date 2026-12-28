import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { Link } from 'react-router';
import { api, unwrap } from '../../api/client';
import { useAuth } from '../../app/auth';
import { ErrorAlert } from '../../components/ErrorAlert';

const NOTE_MAX = 2000;

/**
 * IN-141: take back an approved merge before GitHub merges it. The task goes back to the developer with the note and
 * every open review comment, as after a rejection; the server asks for a fresh authenticator code.
 */
export function WithdrawForm({ approvalId, onWithdrawn }: { approvalId: string; onWithdrawn: () => void }) {
  const { user } = useAuth();
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const [code, setCode] = useState('');
  const [noteMissing, setNoteMissing] = useState(false);
  const enrolled = user?.mfaEnabled === true;
  const withdraw = useMutation({
    mutationFn: () => unwrap(api.POST('/api/v1/approvals/{id}/withdraw', { params: { path: { id: approvalId } }, body: { note: note.trim(), totpCode: code } })),
    onSuccess: () => {
      onWithdrawn();
      return Promise.all([qc.invalidateQueries({ queryKey: ['approval', approvalId] }), qc.invalidateQueries({ queryKey: ['approvals'] })]);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!note.trim()) {
      setNoteMissing(true);
      return;
    }
    withdraw.mutate();
  };
  return (
    <form className="card form" aria-label="Withdraw approval" onSubmit={submit}>
      <p>
        Changed your mind? Until the pull request is merged on GitHub you can take this approval back. The developer gets your note and
        every open review comment.
      </p>
      <label>
        Note for the developer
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
      {noteMissing ? <p className="field-error">Write a note: the developer works from it.</p> : null}
      {enrolled ? (
        <label>
          Authenticator code
          <input inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
        </label>
      ) : (
        <p className="field-error">
          Withdrawing needs two-factor authentication. <Link to="/settings#two-factor">Set up two-factor in Settings</Link>.
        </p>
      )}
      <ErrorAlert error={withdraw.error} />
      <div className="row">
        <button type="submit" className="danger" disabled={withdraw.isPending || !enrolled}>
          Withdraw approval
        </button>
      </div>
    </form>
  );
}
