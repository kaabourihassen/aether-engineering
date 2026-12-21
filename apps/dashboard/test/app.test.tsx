import { screen, waitFor } from '@testing-library/react';
import { notifyManager } from '@tanstack/react-query';
import { http, HttpResponse } from 'msw';
import { api, unwrap } from '../src/api/client';
import { ApiError } from '../src/api/errors';
import { axeViolations } from './axe';
import { loggedOut, ME, problem, url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

const loginOk = (seen: unknown[] = []) =>
  http.post(url('/api/v1/auth/login'), async ({ request }) => {
    seen.push(await request.json());
    return HttpResponse.json({ user: ME.user, csrfToken: ME.csrfToken });
  });

async function fillLogin(user: ReturnType<typeof renderApp>['user']) {
  await user.type(await screen.findByLabelText('Email'), 'po@aether.test');
  await user.type(screen.getByLabelText('Password'), 'secret');
  await user.click(screen.getByRole('button', { name: 'Log in' }));
}

describe('app shell (Task 4)', () => {
  it('goes straight back to the page after logging in, never bouncing through /login again', async () => {
    server.use(loginOk());
    const { router, user } = renderApp('/approvals');
    await screen.findByRole('heading', { name: 'Approvals' });
    server.use(http.get(url('/api/v1/projects'), () => problem(401, 'UNAUTHENTICATED', 'Authentication required'), { once: true }));
    await unwrap(api.GET('/api/v1/projects')).catch(() => undefined);
    await screen.findByLabelText('Email');
    const visited: string[] = [];
    const stop = router.subscribe((s) => visited.push(s.location.pathname));
    // A slow device: React Query hands the new session to React a little later than the login request resolves.
    notifyManager.setScheduler((cb) => setTimeout(cb, 30));
    try {
      await fillLogin(user);
      await screen.findByRole('heading', { name: 'Approvals' });
      await waitFor(() => expect(router.state.location.pathname).toBe('/approvals'));
    } finally {
      notifyManager.setScheduler((cb) => setTimeout(cb, 0));
      stop();
    }
    expect(visited.filter((p) => p === '/login')).toEqual([]);
  });

  it('logs in and returns to the page that asked', async () => {
    server.use(loggedOut, loginOk());
    const { router, user } = renderApp('/approvals');
    await fillLogin(user);
    expect(await screen.findByRole('heading', { name: 'Approvals' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/approvals');
  });

  it('asks for a TOTP code when the server requires one', async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(
      loggedOut,
      http.post(url('/api/v1/auth/login'), async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        bodies.push(body);
        return body.totpCode ? HttpResponse.json({ user: ME.user, csrfToken: ME.csrfToken }) : problem(401, 'MFA_REQUIRED', 'TOTP code required');
      }),
    );
    const { user } = renderApp('/projects');
    await fillLogin(user);
    await user.type(await screen.findByLabelText('Authenticator code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByRole('heading', { name: 'Projects' })).toBeInTheDocument();
    expect(bodies.map((b) => b.totpCode)).toEqual([undefined, '123456']);
  });

  it('sends the CSRF token on mutations only', async () => {
    const headers: Record<string, string | null> = {};
    server.use(
      http.get(url('/api/v1/projects'), ({ request }) => {
        headers.get = request.headers.get('x-csrf-token');
        return HttpResponse.json({ items: [] });
      }),
      http.post(url('/api/v1/projects/:id/repositories'), ({ request }) => {
        headers.post = request.headers.get('x-csrf-token');
        return new HttpResponse(null, { status: 204 });
      }),
    );
    renderApp('/projects');
    await screen.findByRole('heading', { name: 'Projects' });
    await unwrap(api.GET('/api/v1/projects'));
    await unwrap(api.POST('/api/v1/projects/{id}/repositories', { params: { path: { id: ME.user.id } }, body: { fullName: 'a/b', defaultBranch: 'main' } })).catch(() => undefined);
    expect(headers).toEqual({ get: null, post: ME.csrfToken });
  });

  it('shows the reason on 403 without leaving the page', async () => {
    server.use(http.post(url('/api/v1/projects'), () => problem(403, 'FORBIDDEN', 'Forbidden', 'Only the owner may do this')));
    const { router } = renderApp('/projects');
    await screen.findByRole('heading', { name: 'Projects' });
    const error = await unwrap(api.POST('/api/v1/projects', { body: { key: 'K1', name: 'n' } })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).display).toBe('Only the owner may do this');
    await new Promise((r) => setTimeout(r, 50));
    expect(router.state.location.pathname).toBe('/projects');
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
  });

  it('returns to login when the session expires mid-use, then back to the page', async () => {
    server.use(loginOk());
    const { router, user } = renderApp('/approvals');
    await screen.findByRole('heading', { name: 'Approvals' });
    // The old session is gone once: the next projects request (after the new login) succeeds, as it would.
    server.use(http.get(url('/api/v1/projects'), () => problem(401, 'UNAUTHENTICATED', 'Authentication required'), { once: true }));
    await unwrap(api.GET('/api/v1/projects')).catch(() => undefined);
    await fillLogin(user);
    await screen.findByRole('heading', { name: 'Approvals' });
    expect(router.state.location.pathname).toBe('/approvals');
  });

  it('shows the unreachable banner and recovers', async () => {
    let calls = 0;
    server.use(http.get(url('/api/v1/auth/me'), () => (++calls === 1 ? new HttpResponse('Bad Gateway', { status: 502 }) : HttpResponse.json(ME))));
    renderApp('/projects');
    expect(await screen.findByRole('status')).toHaveTextContent(/control plane unreachable/i);
    expect(await screen.findByRole('heading', { name: 'Projects' })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
  });

  it('has no axe violations on the login page', async () => {
    server.use(loggedOut);
    const { container } = renderApp('/projects');
    await screen.findByLabelText('Email');
    expect(await axeViolations(container)).toEqual([]);
  });
});
