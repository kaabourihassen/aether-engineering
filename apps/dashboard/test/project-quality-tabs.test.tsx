import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { axeViolations } from './axe';
import { communication, P1, PR1, project, pullRequestListItem, R1, securityFinding, T1 } from './fixtures';
import { url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

const projectRoute = http.get(url(`/api/v1/projects/${P1}`), () => HttpResponse.json(project()));

describe('project quality tabs (M6b Task 5)', () => {
  it('the project has Pull requests, Security and Communication tabs', async () => {
    server.use(projectRoute, http.get(url(`/api/v1/projects/${P1}/pull-requests`), () => HttpResponse.json({ items: [] })));
    renderApp(`/projects/${P1}/pull-requests`);
    const tabs = within(await screen.findByRole('tablist', { name: 'Project sections' }));
    expect(tabs.getByRole('tab', { name: 'Pull requests' })).toHaveAttribute('href', `/projects/${P1}/pull-requests`);
    expect(tabs.getByRole('tab', { name: 'Security' })).toHaveAttribute('href', `/projects/${P1}/security`);
    expect(tabs.getByRole('tab', { name: 'Communication' })).toHaveAttribute('href', `/projects/${P1}/communication`);
    expect(await screen.findByText('No pull requests yet.')).toBeInTheDocument();
  });

  it('the pull requests tab lists PRs with their status', async () => {
    server.use(projectRoute, http.get(url(`/api/v1/projects/${P1}/pull-requests`), () => HttpResponse.json({ items: [pullRequestListItem()] })));
    renderApp(`/projects/${P1}/pull-requests`);
    const table = await screen.findByRole('table', { name: 'Pull requests' });
    const row = (await within(table).findAllByRole('row'))[1]!;
    expect(within(row).getByRole('link', { name: 'PR #7' })).toHaveAttribute('href', `/pull-requests/${PR1}`);
    expect(within(row).getByRole('link', { name: /SHOP-1/ })).toHaveAttribute('href', `/tasks/${T1}`);
    expect(row).toHaveTextContent('Approved');
    expect(row).toHaveTextContent('Not required');
  });

  it('the security tab defaults to open findings and filters by severity', async () => {
    const seen: string[] = [];
    server.use(projectRoute, http.get(url(`/api/v1/projects/${P1}/security-findings`), ({ request }) => {
      seen.push(new URL(request.url).search);
      return HttpResponse.json({ items: [securityFinding()] });
    }));
    const { user } = renderApp(`/projects/${P1}/security`);
    const table = await screen.findByRole('table', { name: 'Security findings' });
    const row = (await within(table).findAllByRole('row'))[1]!;
    expect(row).toHaveTextContent('SQL injection');
    expect(row).toHaveTextContent('acme/shop');
    expect(row).toHaveTextContent('src/db.ts:12');
    expect(row).toHaveTextContent('semgrep');
    expect(seen[0]).toBe('?status=open');
    await user.selectOptions(screen.getByLabelText('Severity'), 'HIGH');
    await vi.waitFor(() => expect(seen.at(-1)).toBe('?status=open&severity=HIGH'));
    await user.selectOptions(screen.getByLabelText('Status'), '');
    await vi.waitFor(() => expect(seen.at(-1)).toBe('?severity=HIGH'));
  });

  it('the communication tab shows handoffs and escalations and filters by kind', async () => {
    const seen: string[] = [];
    server.use(projectRoute, http.get(url(`/api/v1/projects/${P1}/communications`), ({ request }) => {
      seen.push(new URL(request.url).search);
      return HttpResponse.json({
        items: [
          communication({ id: `escalation:${R1}:0`, kind: 'escalation', details: { runId: R1, severity: 'blocking', audience: 'product-owner', question: 'Which currency?', context: 'x', options: ['EUR', 'USD'] } }),
          communication(),
        ],
      });
    }));
    const { user } = renderApp(`/projects/${P1}/communication`);
    const list = await screen.findByRole('list', { name: 'Communication' });
    const entries = await within(list).findAllByRole('article');
    expect(entries[0]).toHaveTextContent('Escalation');
    expect(entries[0]).toHaveTextContent('Which currency?');
    expect(entries[0]).toHaveTextContent('EUR');
    expect(entries[1]).toHaveTextContent('Handoff');
    expect(entries[1]).toHaveTextContent('to qa');
    expect(entries[1]).toHaveTextContent('Ready for QA');
    expect(within(entries[1]!).getByRole('link', { name: 'SHOP-1' })).toHaveAttribute('href', `/tasks/${T1}`);
    expect(seen[0]).toBe('');
    await user.selectOptions(screen.getByLabelText('Kind'), 'escalation');
    await vi.waitFor(() => expect(seen.at(-1)).toBe('?kind=escalation'));
  });

  it('has no serious accessibility violations', async () => {
    server.use(
      projectRoute,
      http.get(url(`/api/v1/projects/${P1}/pull-requests`), () => HttpResponse.json({ items: [pullRequestListItem()] })),
      http.get(url(`/api/v1/projects/${P1}/security-findings`), () => HttpResponse.json({ items: [securityFinding()] })),
      http.get(url(`/api/v1/projects/${P1}/communications`), () => HttpResponse.json({ items: [communication()] })),
    );
    for (const [tab, role, name] of [['pull-requests', 'table', 'Pull requests'], ['security', 'table', 'Security findings'], ['communication', 'list', 'Communication']] as const) {
      const v = renderApp(`/projects/${P1}/${tab}`);
      await screen.findByRole(role, { name });
      expect(await axeViolations(v.container)).toEqual([]);
      v.unmount();
    }
  });
});
