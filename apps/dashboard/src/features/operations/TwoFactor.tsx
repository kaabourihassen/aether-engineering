import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { api, unwrap } from '../../api/client';
import { useAuth } from '../../app/auth';
import { ErrorAlert } from '../../components/ErrorAlert';

/**
 * IN-138: enrol an authenticator app (doc 13: step-up TOTP for approvals). The key is the user's own second factor,
 * shown once to the user who asked for it; the server keeps it sealed and never returns it again.
 */
export function TwoFactor() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const [code, setCode] = useState('');
  const [done, setDone] = useState(false);
  const enroll = useMutation({ mutationFn: () => unwrap(api.POST('/api/v1/auth/totp/enroll')) });
  const verify = useMutation({
    mutationFn: () => unwrap(api.POST('/api/v1/auth/totp/verify', { body: { code } })),
    onSuccess: async () => {
      setDone(true);
      enroll.reset();
      setCode('');
      await qc.invalidateQueries({ queryKey: ['me'] });
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    verify.mutate();
  };
  const on = done || user?.mfaEnabled === true;
  return (
    <section id="two-factor" aria-labelledby="two-factor-title">
      <h2 id="two-factor-title">Two-factor authentication</h2>
      {done ? (
        <p role="status">Two-factor is on. Merge approvals will ask for a code from your app.</p>
      ) : on ? (
        <p>Two-factor is on. Merge approvals ask for a code from your app.</p>
      ) : enroll.data ? (
        <form className="form" aria-label="Confirm two-factor" onSubmit={submit}>
          <p>
            Add this key to an authenticator app (for example Google Authenticator, Microsoft Authenticator or 1Password), then enter the
            6-digit code it shows. Don't share the key.
          </p>
          <p>
            Key: <code>{enroll.data.secret}</code>
          </p>
          <p>
            <a href={enroll.data.otpauthUri}>Open in an authenticator app</a>
          </p>
          <label>
            Code from the app
            <input inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value)} />
          </label>
          <ErrorAlert error={verify.error} />
          <div className="row">
            <button type="submit" disabled={verify.isPending}>
              Turn on two-factor
            </button>
          </div>
        </form>
      ) : (
        <>
          <p>
            Status: <strong>Off</strong>. Approving a merge needs a code from an authenticator app.
          </p>
          <ErrorAlert error={enroll.error} />
          <button type="button" onClick={() => enroll.mutate()} disabled={enroll.isPending}>
            Set up two-factor
          </button>
        </>
      )}
    </section>
  );
}
