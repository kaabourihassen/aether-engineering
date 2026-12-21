import { QueryClient } from '@tanstack/react-query';
import { Unreachable } from '../api/errors';

/** Queries retry only while the control plane is unreachable (with backoff); an API answer is final. */
export function makeQueryClient(opts: { retryDelayMs?: (attempt: number) => number } = {}): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: (_count, error) => error instanceof Unreachable,
        retryDelay: opts.retryDelayMs ?? ((attempt) => Math.min(1000 * 2 ** attempt, 15_000)),
      },
      mutations: { retry: false },
    },
  });
}
