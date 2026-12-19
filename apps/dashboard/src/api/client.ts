import createClient from 'openapi-fetch';
import { ApiError, toApiError, Unreachable } from './errors';
import type { paths } from './schema';

// Absolute same-origin base: the SPA is served by the nginx that proxies /api, so the session cookie
// (HttpOnly, SameSite=Strict) is sent and nothing crosses origins.
// `fetch` is looked up per call (not captured at load) so tests can intercept it.
export const api = createClient<paths>({ baseUrl: globalThis.location?.origin ?? '', credentials: 'same-origin', fetch: (request) => globalThis.fetch(request) });

let csrfToken: string | null = null;
/** Set from the login and /auth/me answers; sent on every mutating request (doc 13 TH9). */
export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
api.use({
  onRequest({ request }) {
    if (!SAFE.has(request.method) && csrfToken) request.headers.set('x-csrf-token', csrfToken);
    return request;
  },
});

// ---- reachability (the "control plane unreachable" banner) and session expiry ----
type Listener = () => void;
const reachListeners = new Set<Listener>();
let reachable = true;
export const reachability = {
  get: (): boolean => reachable,
  subscribe: (l: Listener): (() => void) => {
    reachListeners.add(l);
    return () => void reachListeners.delete(l);
  },
  set: (value: boolean): void => {
    if (value === reachable) return;
    reachable = value;
    reachListeners.forEach((l) => l());
  },
};

const expiredListeners = new Set<Listener>();
/** Called when any request answers 401 UNAUTHENTICATED: the session is gone (expired, logged out elsewhere). */
export function onSessionExpired(l: Listener): () => void {
  expiredListeners.add(l);
  return () => void expiredListeners.delete(l);
}

const GATEWAY = new Set([502, 503, 504]);

/** Awaits an openapi-fetch call: its data, or an ApiError / Unreachable. */
export async function unwrap<T>(call: Promise<{ data?: T; error?: unknown; response: Response }>): Promise<T> {
  let result: { data?: T; error?: unknown; response: Response };
  try {
    result = await call;
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e;
    reachability.set(false);
    throw new Unreachable();
  }
  const { response } = result;
  if (GATEWAY.has(response.status)) {
    reachability.set(false);
    throw new Unreachable(response.status);
  }
  reachability.set(true);
  if (!response.ok) {
    const error = toApiError(response.status, result.error);
    if (error.status === 401 && error.code === 'UNAUTHENTICATED') expiredListeners.forEach((l) => l());
    throw error;
  }
  return result.data as T;
}

export { ApiError, Unreachable };
