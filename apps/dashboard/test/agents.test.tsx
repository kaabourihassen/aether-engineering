import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { axeViolations } from './axe';
import { agentDetail, agentSummary } from './fixtures';
import { ME, url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

const detail = (d = agentDetail()) => [
  http.get(url('/api/v1/agents/code-reviewer'), () => HttpResponse.json(d)),
  http.get(url('/api/v1/agents/code-reviewer/runs'), () => HttpResponse.json({ items: [] })),
];
const asMember = http.get(url('/api/v1/auth/me'), () => HttpResponse.json({ ...ME, user: { ...ME.user, role: 'maintainer' } }));

describe('agents (M6a Task 3)', () => {
  it('lists each agent with version and 7-day success', async () => {
    server.use(http.get(url('/api/v1/agents'), () => HttpResponse.json({ items: [agentSummary(), agentSummary({ key: 'qa-engineer', displayName: 'QA Engineer', enabled: false, successRate7d: null, runs7d: 0 })] })));
    renderApp('/agents');
    const row = (await screen.findByRole('link', { name: 'Code Reviewer' })).closest('tr')!;
    expect(row).toHaveTextContent('1.1.0');
    expect(row).toHaveTextContent('92%');
    expect(screen.getByRole('link', { name: 'QA Engineer' }).closest('tr')).toHaveTextContent('Disabled');
  });

  it('shows versions, evals and the prompt as text', async () => {
    server.use(...detail(agentDetail({ prompt: '<script>alert(1)</script> **bold**' })));
    const { container } = renderApp('/agents/code-reviewer');
    const evals = await screen.findByRole('table', { name: 'Eval results' });
    const row = within(evals).getAllByRole('row')[1]!;
    expect(row).toHaveTextContent('code-reviewer');
    expect(row).toHaveTextContent('Passed');
    expect(row).toHaveTextContent('recall 0.95');
    expect(within(screen.getByRole('table', { name: 'Versions' })).getByText('1.0.0')).toBeInTheDocument();
    expect(screen.getByText('<script>alert(1)</script> **bold**')).toBeInTheDocument();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('strong')?.textContent).not.toBe('bold');
  });

  it('says when an agent has no eval results', async () => {
    server.use(...detail(agentDetail({ evals: [] })));
    renderApp('/agents/code-reviewer');
    expect(await screen.findByText('No eval results recorded for this agent.')).toBeInTheDocument();
  });

  it('a member sees no activate or disable controls', async () => {
    server.use(asMember, ...detail());
    renderApp('/agents/code-reviewer');
    await screen.findByRole('table', { name: 'Versions' });
    expect(screen.queryByRole('button', { name: /Activate/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Disable/ })).toBeNull();
  });

  it('an owner activates a version after confirming', async () => {
    let posted = '';
    server.use(
      ...detail(),
      http.post(url('/api/v1/agents/code-reviewer/versions/1.0.0/activate'), ({ request }) => {
        posted = request.url;
        return HttpResponse.json(agentDetail());
      }),
    );
    const { user } = renderApp('/agents/code-reviewer');
    await user.click(await screen.findByRole('button', { name: 'Activate 1.0.0' }));
    expect(posted).toBe('');
    await user.click(screen.getByRole('button', { name: 'Confirm activate' }));
    await waitFor(() => expect(posted).toContain('/versions/1.0.0/activate'));
  });

  it('an owner disables an agent', async () => {
    let body: unknown;
    server.use(
      ...detail(),
      http.patch(url('/api/v1/agents/code-reviewer'), async ({ request }) => {
        body = await request.json();
        return HttpResponse.json(agentDetail({ enabled: false }));
      }),
    );
    const { user } = renderApp('/agents/code-reviewer');
    await user.click(await screen.findByRole('button', { name: 'Disable agent' }));
    await user.click(screen.getByRole('button', { name: 'Confirm disable' }));
    await waitFor(() => expect(body).toEqual({ enabled: false }));
  });

  it('has no axe violations on the list and detail', async () => {
    server.use(http.get(url('/api/v1/agents'), () => HttpResponse.json({ items: [agentSummary()] })), ...detail());
    const list = renderApp('/agents');
    await screen.findByRole('link', { name: 'Code Reviewer' });
    expect(await axeViolations(list.container)).toEqual([]);
    list.unmount();
    const page = renderApp('/agents/code-reviewer');
    await screen.findByRole('table', { name: 'Eval results' });
    expect(await axeViolations(page.container)).toEqual([]);
  });
});
