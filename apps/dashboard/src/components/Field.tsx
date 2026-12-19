import { type ReactNode, useId } from 'react';
import { ApiError } from '../api/errors';

/** The server's validation messages for one field (problem+json `errors[].path`). */
export function fieldErrors(error: unknown, path: string): string[] {
  return error instanceof ApiError ? (error.errors ?? []).filter((e) => e.path === path).map((e) => e.message) : [];
}

/** A labelled control whose server-side errors are announced with it (aria-describedby). */
export function Field({ label, error, path, hint, children }: {
  label: string;
  error?: unknown;
  path: string;
  hint?: ReactNode;
  children: (props: { id: string; 'aria-describedby'?: string; 'aria-invalid'?: boolean }) => ReactNode;
}) {
  const id = useId();
  const messages = fieldErrors(error, path);
  const describedBy = [hint ? `${id}-hint` : null, messages.length ? `${id}-error` : null].filter(Boolean).join(' ') || undefined;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children({ id, 'aria-describedby': describedBy, ...(messages.length ? { 'aria-invalid': true } : {}) })}
      {hint ? (
        <small id={`${id}-hint`} className="muted">
          {hint}
        </small>
      ) : null}
      {messages.length ? (
        <small id={`${id}-error`} className="field-error">
          {messages.join('; ')}
        </small>
      ) : null}
    </div>
  );
}

/** Errors of fields this form does not show (shown once, as an alert). */
export function otherErrors(error: unknown, shown: string[]): unknown {
  if (!(error instanceof ApiError) || !error.errors?.length) return error;
  return error.errors.every((e) => shown.includes(e.path)) ? null : error;
}
