import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { axeViolations } from './axe';
import { agentMetrics, costMetrics, P1 } from './fixtures';
import { url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

function serve(costs = costMetrics()) {
  const seen: URL[] = [];
  server.use(
    http.get(url('/api/v1/metrics/costs'), ({ request }) => {
      const u = new URL(request.url);
      seen.push(u);
      return HttpResponse.json({ ...costs, groupBy: (u.searchParams.get('groupBy') ?? 'day') as never });
    }),
    http.get(url('/api/v1/metrics/agents'), () => HttpResponse.json(agentMetrics())),
  );
  return seen;
}

describe('costs (M6a Task 4)', () => {
  it('shows the groups and a total that equals totalUsd', async () => {
    serve();
    renderApp('/costs');
    const table = await screen.findByRole('table', { name: 'Spend' });
    const rows = within(table).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('2026-12-01');
    expect(rows[1]).toHaveTextContent('$1.0000');
    expect(rows.at(-1)).toHaveTextContent('Total');
    expect(rows.at(-1)).toHaveTextContent('$1.5000');
    expect(rows.at(-1)).toHaveTextContent('30');
    const agents = screen.getByRole('table', { name: 'Agents' });
    expect(within(agents).getByText('code-reviewer').closest('tr')).toHaveTextContent('75%');
  });

  it('changing group-by refetches with it and keeps it in the URL', async () => {
    const seen = serve();
    const { user, router } = renderApp('/costs');
    await screen.findByRole('table', { name: 'Spend' });
    await user.selectOptions(screen.getByLabelText('Group by'), 'model');
    await waitFor(() => expect(seen.at(-1)?.searchParams.get('groupBy')).toBe('model'));
    expect(router.state.location.search).toContain('groupBy=model');
  });

  it('sends the chosen range', async () => {
    const seen = serve();
    renderApp('/costs?from=2026-03-01&to=2026-03-04');
    await screen.findByRole('table', { name: 'Spend' });
    expect(seen.at(-1)?.searchParams.get('from')).toBe('2026-03-01');
    expect(seen.at(-1)?.searchParams.get('to')).toBe('2026-03-04');
  });

  it('final review: editing one date sends both bounds', async () => {
    const seen = serve();
    renderApp('/costs');
    await screen.findByRole('table', { name: 'Spend' });
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-12-01' } }); // jsdom cannot type into a date input
    await waitFor(() => expect(seen.at(-1)?.searchParams.get('from')).toBe('2026-12-01'));
    expect(seen.at(-1)?.searchParams.get('to')).toBe('2026-12-24');
    expect(screen.getByLabelText('To')).toHaveValue('2026-12-24');
  });

  it('an empty period says so', async () => {
    serve(costMetrics({ totalUsd: 0, llmCalls: 0, inputTokens: 0, outputTokens: 0, groups: [] }));
    renderApp('/costs');
    expect(await screen.findByText('No spend in this period.')).toBeInTheDocument();
  });

  it('shows Unassigned for calls without a project and links projects', async () => {
    serve(
      costMetrics({
        groupBy: 'project',
        groups: [
          { key: P1, label: 'Shop', costUsd: 1, llmCalls: 1, inputTokens: 1, outputTokens: 1 },
          { key: null, label: 'Unassigned', costUsd: 0.5, llmCalls: 1, inputTokens: 1, outputTokens: 1 },
        ],
      }),
    );
    renderApp('/costs?groupBy=project');
    expect(await screen.findByText('Unassigned')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Shop' })).toHaveAttribute('href', `/projects/${P1}`);
  });

  it('has no axe violations', async () => {
    serve();
    const { container } = renderApp('/costs');
    await screen.findByRole('table', { name: 'Spend' });
    expect(await axeViolations(container)).toEqual([]);
  });
});
