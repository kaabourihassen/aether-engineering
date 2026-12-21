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
/** Untouched copies of mutating requests, for the one retry below (a sent request's body is consumed). */
const pristine = new WeakMap<Request, Request>();

/** The session's current CSRF token, or null when there is no session or it cannot be read. */
async function freshCsrfToken(): Promise<string | null> {
  try {
    const res = await globalThis.fetch(new Request(`${globalThis.location?.origin ?? ''}/api/v1/auth/me`, { credentials: 'same-origin' }));
    if (!res.ok) return null;
    const me = (await res.json()) as { csrfToken?: unknown };
    return typeof me.csrfToken === 'string' ? me.csrfToken : null;
  } catch {
    return null;
  }
}

api.use({
  onRequest({ request }) {
    if (SAFE.has(request.method)) return request;
    if (csrfToken) request.headers.set('x-csrf-token', csrfToken);
    pristine.set(request, request.clone());
    return request;
  },
  /**
   * A login in another tab replaces the shared session cookie, and with it the CSRF token this tab holds in
   * memory: every mutation would answer 403 until a reload. On a 403 to a mutation, read the session's current
   * token once; if it changed, retry the request once with it. Otherwise the 403 stands (a real refusal).
   */
  async onResponse({ request, response }) {
    const copy = pristine.get(request);
    if (response.status !== 403 || !copy) return response;
    pristine.delete(request);
    const sent = request.headers.get('x-csrf-token');
    const token = await freshCsrfToken();
    if (!token || token === sent) return response;
    setCsrfToken(token);
    copy.headers.set('x-csrf-token', token);
    return globalThis.fetch(copy);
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
