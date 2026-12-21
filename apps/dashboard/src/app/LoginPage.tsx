import { type FormEvent, useState } from 'react';
import { Navigate, useLocation } from 'react-router';
import { ApiError } from '../api/errors';
import { ErrorAlert } from '../components/ErrorAlert';
import { useAuth } from './auth';

export function LoginPage() {
  const auth = useAuth();
  const from = (useLocation().state as { from?: string } | null)?.from ?? '/projects';
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [needTotp, setNeedTotp] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  if (auth.status === 'authenticated') return <Navigate to={from} replace />;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      // No navigate() here: the <Navigate> above takes over once the auth context reports the session. Navigating
      // before that render lets RequireAuth see the old anonymous state and bounce back to /login.
      await auth.login(email, password, needTotp ? totp : undefined);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'MFA_REQUIRED' && !needTotp) setNeedTotp(true);
      else setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login">
      <h1>Aether Engineering</h1>
      <form onSubmit={(e) => void submit(e)} className="card form" aria-label="Log in">
        <label>
          Email
          <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Password
          <input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {needTotp ? (
          <label>
            Authenticator code
            <input inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required value={totp} onChange={(e) => setTotp(e.target.value)} autoFocus />
          </label>
        ) : null}
        <ErrorAlert error={error} />
        <button type="submit" disabled={busy}>
          {busy ? 'Logging in…' : 'Log in'}
        </button>
      </form>
    </main>
  );
}
