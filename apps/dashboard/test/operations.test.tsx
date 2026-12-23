import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { axeViolations } from './axe';
import { A1, deadLetter, DL1, modelPrice, P1, project, repository, REPO1, securityFinding, settings } from './fixtures';
import { problem, url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

describe('repositories tab', () => {
  it('lists repositories and shows the guard reasons when enable is refused', async () => {
    server.use(
      http.get(url(`/api/v1/projects/${P1}`), () => HttpResponse.json(project())),
      http.get(url(`/api/v1/projects/${P1}/repositories`), () => HttpResponse.json({ items: [repository()] })),
      http.post(url(`/api/v1/repositories/${REPO1}/enable`), () =>
        HttpResponse.json(
          { type: 'https://aether.local/problems/guard_failed', title: 'Conflict', status: 409, code: 'GUARD_FAILED', detail: 'The default branch of acme/shop is not protected', reasons: ['main is not protected'], approvalId: A1 },
          { status: 409, headers: { 'content-type': 'application/problem+json' } },
        ),
      ),
    );
    const { user } = renderApp(`/projects/${P1}/repositories`);
    const table = await screen.findByRole('table', { name: 'Repositories' });
    expect(table).toHaveTextContent('acme/shop');
    expect(table).toHaveTextContent('Disabled');
    await user.click(within(table).getByRole('button', { name: 'Enable acme/shop' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('not protected');
    expect(alert).toHaveTextContent('main is not protected');
    expect(within(alert).getByRole('link', { name: 'Decide the override approval' })).toHaveAttribute('href', `/approvals/${A1}`);
  });
});

describe('dead letters', () => {
  it('retries and resolves dead letters (resolve needs a note)', async () => {
    const posted: { path: string; body: unknown }[] = [];
    let items = [deadLetter(), deadLetter({ id: '00000000-0000-4000-8000-000000000d02', jobId: 'x', run: null })];
    server.use(
      http.get(url('/api/v1/dead-letters'), ({ request }) => {
        expect(new URL(request.url).searchParams.get('status')).toBe('open');
        return HttpResponse.json({ items });
      }),
      http.post(url('/api/v1/dead-letters/:id/:action'), async ({ params, request }) => {
        posted.push({ path: `${String(params.id)}/${String(params.action)}`, body: await request.json() });
        items = items.filter((i) => i.id !== params.id);
        return HttpResponse.json({ ...deadLetter(), resolvedAt: '2026-12-23T00:00:00.000Z', resolution: 'resolved: x', run: undefined });
      }),
    );
    const { user, container } = renderApp('/dead-letters');
    const table = await screen.findByRole('table', { name: 'Dead letters' });
    expect(table).toHaveTextContent('LLM_DOWN: llm 503');
    expect(within(table).getByRole('link', { name: 'backend-developer' })).toHaveAttribute('href', `/runs/${deadLetter().jobId}`);
    expect(await axeViolations(container)).toEqual([]);

    await user.click(within(table).getAllByRole('button', { name: 'Retry' })[0]!);
    await waitFor(() => expect(posted).toEqual([{ path: `${DL1}/retry`, body: {} }]));

    const resolve = await screen.findByRole('button', { name: 'Resolve' });
    await user.click(resolve);
    expect(posted).toHaveLength(1); // no note yet
    await user.type(screen.getByLabelText('Resolution note'), 'not needed any more');
    await user.click(screen.getByRole('button', { name: 'Resolve' }));
    await waitFor(() => expect(posted[1]).toEqual({ path: '00000000-0000-4000-8000-000000000d02/resolve', body: { note: 'not needed any more' } }));
  });
});

describe('settings', () => {
  it('shows configuration and secret presence, never values', async () => {
    server.use(
      http.get(url('/api/v1/settings'), () => HttpResponse.json(settings())),
      http.get(url('/api/v1/settings/model-prices'), () => HttpResponse.json({ items: [modelPrice()] })),
    );
    const { container } = renderApp('/settings');
    const secrets = await screen.findByRole('table', { name: 'Secrets' });
    expect(within(secrets).getByRole('row', { name: /Evidence signing key Set/ })).toBeInTheDocument();
    expect(within(secrets).getByRole('row', { name: /Token signing key Not set/ })).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Model aliases' })).toHaveTextContent('claude-sonnet-5-5');
    expect(screen.getByRole('table', { name: 'Model prices' })).toHaveTextContent('claude-opus-5-5');
    expect(screen.getByText('aether-dev')).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('adds a model price', async () => {
    let body: unknown;
    server.use(
      http.get(url('/api/v1/settings'), () => HttpResponse.json(settings())),
      http.get(url('/api/v1/settings/model-prices'), () => HttpResponse.json({ items: [] })),
      http.put(url('/api/v1/settings/model-prices'), async ({ request }) => {
        body = await request.json();
        return HttpResponse.json(modelPrice({ model: 'claude-haiku-5-5' }));
      }),
    );
    const { user } = renderApp('/settings');
    const form = await screen.findByRole('form', { name: 'Add a model price' });
    await user.type(within(form).getByLabelText('Provider'), 'anthropic');
    await user.type(within(form).getByLabelText('Model'), 'claude-haiku-5-5');
    await user.type(within(form).getByLabelText('Input $/MTok'), '0.1');
    await user.type(within(form).getByLabelText('Output $/MTok'), '0.5');
    await user.click(within(form).getByRole('button', { name: 'Save price' }));
    await waitFor(() => expect(body).toEqual({ provider: 'anthropic', model: 'claude-haiku-5-5', inputPerMtok: 0.1, outputPerMtok: 0.5 }));
  });
});

describe('security finding triage', () => {
  it('triages a HIGH finding with a TOTP code; a MEDIUM one asks for none', async () => {
    let body: unknown;
    const high = securityFinding();
    const medium = securityFinding({ id: '00000000-0000-4000-8000-000000000902', severity: 'MEDIUM', title: 'Weak hash' });
    server.use(
      http.get(url(`/api/v1/projects/${P1}`), () => HttpResponse.json(project())),
      http.get(url(`/api/v1/projects/${P1}/security-findings`), () => HttpResponse.json({ items: [high, medium] })),
      http.patch(url(`/api/v1/security-findings/${high.id}`), async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ ...high, status: 'accepted_risk', repositoryFullName: undefined });
      }),
      http.patch(url(`/api/v1/security-findings/${medium.id}`), () => problem(403, 'FORBIDDEN', 'Forbidden')),
    );
    const { user } = renderApp(`/projects/${P1}/security`);
    await user.click(await screen.findByRole('button', { name: 'Triage SQL injection' }));
    const form = screen.getByRole('form', { name: 'Triage SQL injection' });
    await user.selectOptions(within(form).getByLabelText('New status'), 'accepted_risk');
    await user.type(within(form).getByLabelText('Note'), 'internal only');
    await user.type(within(form).getByLabelText('Authenticator code'), '123456');
    await user.click(within(form).getByRole('button', { name: 'Save triage' }));
    await waitFor(() => expect(body).toEqual({ status: 'accepted_risk', note: 'internal only', totpCode: '123456' }));

    await user.click(screen.getByRole('button', { name: 'Triage Weak hash' }));
    const second = screen.getByRole('form', { name: 'Triage Weak hash' });
    expect(within(second).queryByLabelText('Authenticator code')).toBeNull();
  });
});
