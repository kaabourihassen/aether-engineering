import { ApiError, Unreachable } from '../api/errors';

/** An error a person can act on: the server's own explanation for API errors. */
export function ErrorAlert({ error }: { error: unknown }) {
  if (!error) return null;
  const text =
    error instanceof ApiError ? error.display : error instanceof Unreachable ? 'The control plane is unreachable. Try again in a moment.' : 'Something went wrong.';
  return (
    <div role="alert" className="alert">
      {text}
      {error instanceof ApiError && error.errors?.length ? (
        <ul>
          {error.errors.map((e) => (
            <li key={`${e.path}:${e.message}`}>
              {e.path ? <code>{e.path}</code> : null} {e.message}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
