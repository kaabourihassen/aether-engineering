import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, unwrap } from '../../api/client';
import { ApiError } from '../../api/errors';
import { useAuth } from '../../app/auth';
import { ErrorAlert } from '../../components/ErrorAlert';

type Decision = 'approve' | 'reject';
const NOTE_MAX = 2000;

/**
 * Approve, or reject with a note (the agent revises from it). One request per decision, whatever the clicks
 * (Review Focus 3); a TOTP code is asked only when the server answers MFA_REQUIRED (step-up kinds).
 */
export function DecisionForm({ approvalId, onConflict }: { approvalId: string; onConflict: (message: string) => void }) {
  const [note, setNote] = useState('');
  const [totp, setTotp] = useState('');
  const [needTotp, setNeedTotp] = useState(false);
  const [noteMissing, setNoteMissing] = useState(false);
  const inFlight = useRef(false);
  const qc = useQueryClient();
  const navigate = useNavigate();
  // IN-138: without an enrolled authenticator a code can't be given: point to the setup instead of asking.
  const enrolled = useAuth().user?.mfaEnabled === true;

  const decide = useMutation({
    mutationFn: (kind: Decision) => {
      const body = { ...(note.trim() ? { note: note.trim() } : {}), ...(needTotp ? { totpCode: totp } : {}) };
      const params = { params: { path: { id: approvalId } }, body };
      return unwrap(kind === 'approve' ? api.POST('/api/v1/approvals/{id}/approve', params) : api.POST('/api/v1/approvals/{id}/reject', params));
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['approvals'] });
      void navigate('/approvals');
    },
    onError: async (error) => {
      if (error instanceof ApiError && error.code === 'MFA_REQUIRED' && enrolled) setNeedTotp(true);
      if (error instanceof ApiError && error.status === 409) {
        // Decided elsewhere (another tab, superseded by a new revision): show why, then the current state.
        onConflict(error.display);
        await qc.invalidateQueries({ queryKey: ['approval', approvalId] });
      }
    },
    onSettled: () => {
      inFlight.current = false;
    },
  });

  const run = (kind: Decision) => {
    if (inFlight.current) return;
    if (kind === 'reject' && !note.trim()) {
      setNoteMissing(true);
      return;
    }
    inFlight.current = true;
    decide.mutate(kind);
  };
  const mfaError = decide.error instanceof ApiError && decide.error.code === 'MFA_REQUIRED';

  return (
    <form className="card form" aria-label="Decision" onSubmit={(e) => e.preventDefault()}>
      <label>
        Note (required to reject)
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
      {noteMissing ? <p className="field-error">Write a note: the agent revises the proposal from it.</p> : null}
      {needTotp ? (
        <label>
          Authenticator code
          <input inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} value={totp} onChange={(e) => setTotp(e.target.value)} autoFocus />
        </label>
      ) : null}
      {mfaError && !enrolled ? (
        <p role="alert" className="field-error">
          Approving this needs two-factor authentication, and your account doesn't have it yet.{' '}
          <Link to="/settings#two-factor">Set up two-factor in Settings</Link>, then come back to approve.
        </p>
      ) : null}
      <ErrorAlert error={mfaError ? null : decide.error} />
      <div className="row">
        <button type="button" disabled={decide.isPending} onClick={() => run('approve')}>
          Approve
        </button>
        <button type="button" className="danger" disabled={decide.isPending} onClick={() => run('reject')}>
          Reject
        </button>
      </div>
    </form>
  );
}
