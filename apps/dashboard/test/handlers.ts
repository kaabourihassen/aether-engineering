import { http, HttpResponse } from 'msw';
import type { ApiResponse } from '../src/api/types';

/** Absolute URLs: the client's base is the page origin (jsdom: http://localhost:3000). */
export const url = (path: string) => `${location.origin}${path}`;

export const ME: ApiResponse<'/api/v1/auth/me'> = {
  user: { id: '00000000-0000-4000-8000-000000000001', email: 'po@aether.test', displayName: 'Product Owner', role: 'owner', mfaEnabled: false },
  csrfToken: 'csrf-token-1',
  mfaVerified: false,
};

export const problem = (status: number, code: string, title: string, detail?: string, errors?: { path: string; message: string }[]) =>
  HttpResponse.json({ type: `https://aether.local/problems/${code.toLowerCase()}`, title, status, code, ...(detail ? { detail } : {}), ...(errors ? { errors } : {}) }, {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });

export const loggedIn = http.get(url('/api/v1/auth/me'), () => HttpResponse.json(ME));
export const loggedOut = http.get(url('/api/v1/auth/me'), () => problem(401, 'UNAUTHENTICATED', 'Authentication required'));

/** Logged in, with no projects: what the landing page needs. Tests add their own on top. */
export const defaultHandlers = [
  loggedIn,
  http.get(url('/api/v1/projects'), () => HttpResponse.json({ items: [] })),
  http.get(url('/api/v1/approvals'), () => HttpResponse.json({ items: [] })), // the nav's pending count
];
