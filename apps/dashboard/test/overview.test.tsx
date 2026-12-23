import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { axeViolations } from './axe';
import { overview, P1 } from './fixtures';
import { url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

const T1 = '00000000-0000-4000-8000-0000000000f1';

describe('overview (M6a Task 3)', () => {
  beforeEach(() => {
    server.use(
      http.get(url('/api/v1/overview'), () =>
        HttpResponse.json(overview({ blockedTasks: { count: 1, items: [{ id: T1, key: 'SHOP-7', title: 'Charge the card', projectId: P1, blockedReason: 'needs keys' }] } })),
      ),
    );
  });

  it('is the landing page and shows the KPIs', async () => {
    const { router } = renderApp('/');
    const kpis = await screen.findByRole('region', { name: 'Key figures' });
    expect(router.state.location.pathname).toBe('/overview');
    expect(within(kpis).getByText('Active tasks').closest('div')).toHaveTextContent('6');
    expect(within(kpis).getByText('Blocked').closest('div')).toHaveTextContent('1');
    expect(within(kpis).getByText('Running agents').closest('div')).toHaveTextContent('2');
    expect(within(kpis).getByText('Pending approvals').closest('div')).toHaveTextContent('4');
    expect(within(kpis).getByText('Spend this month').closest('div')).toHaveTextContent('$12.3456');
  });

  it('links blocked tasks with their reason', async () => {
    renderApp('/overview');
    const link = await screen.findByRole('link', { name: /SHOP-7/ });
    expect(link).toHaveAttribute('href', `/tasks/${T1}`);
    expect(link.closest('li')).toHaveTextContent('needs keys');
  });

  it('says when nothing is blocked', async () => {
    server.use(http.get(url('/api/v1/overview'), () => HttpResponse.json(overview({ blockedTasks: { count: 0, items: [] } }))));
    renderApp('/overview');
    expect(await screen.findByText('Nothing is blocked.')).toBeInTheDocument();
  });

  it('has no axe violations', async () => {
    const { container } = renderApp('/overview');
    await screen.findByRole('region', { name: 'Key figures' });
    expect(await axeViolations(container)).toEqual([]);
  });
});
