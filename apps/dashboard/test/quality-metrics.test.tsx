import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { agentMetrics, costMetrics, P1, qualityMetrics } from './fixtures';
import { url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

/** M7c (M7 AC 4): every quality metric on one screen, each from the API that computes it from the database. */
function serve(quality = qualityMetrics()) {
  const seen: URL[] = [];
  server.use(
    http.get(url('/api/v1/metrics/quality'), ({ request }) => {
      seen.push(new URL(request.url));
      return HttpResponse.json(quality);
    }),
    http.get(url('/api/v1/metrics/agents'), () => HttpResponse.json(agentMetrics())),
    http.get(url('/api/v1/metrics/costs'), ({ request }) => {
      seen.push(new URL(request.url));
      return HttpResponse.json(costMetrics({ groupBy: 'project', groups: [{ key: P1, label: 'Shop', costUsd: 1.25, llmCalls: 3, inputTokens: 10, outputTokens: 1 }] }));
    }),
  );
  return seen;
}

const stat = async (label: string) => (await screen.findByText(label, { selector: 'dt' })).nextElementSibling;

describe('quality metrics screen (M7 AC 4)', () => {
  it('shows each metric the API gives', async () => {
    serve();
    renderApp('/metrics');
    expect(await screen.findByRole('heading', { level: 1, name: 'Quality metrics' })).toBeInTheDocument();
    expect(await stat('Task completion rate')).toHaveTextContent('75%');
    expect(await stat('Task completion rate')).toHaveTextContent('6 of 8');
    expect(await stat('Review rejection rate')).toHaveTextContent('30%');
    expect(await stat('Security block rate')).toHaveTextContent('25%');
    expect(await stat('QA failure rate')).toHaveTextContent('20%');
    expect(await stat('Average execution time')).toHaveTextContent('1m 35s');
    expect(await stat('Token usage')).toHaveTextContent('1,234,567 in');
    expect(await stat('Token usage')).toHaveTextContent('89,012 out');
    expect(await stat('Blocked tasks')).toHaveTextContent('2');
    const agents = await screen.findByRole('table', { name: 'Agent success rate' });
    expect(within(agents).getByText('code-reviewer').closest('tr')).toHaveTextContent('75%');
    const projects = await screen.findByRole('table', { name: 'Cost per project' });
    expect(within(projects).getByText('Shop').closest('tr')).toHaveTextContent('$1.2500');
  });

  it('a rate over nothing shows a dash', async () => {
    serve(qualityMetrics({ qa: { total: 0, failed: 0, failureRate: null }, runs: { finished: 0, avgDurationMs: null } }));
    renderApp('/metrics');
    expect(await stat('QA failure rate')).toHaveTextContent('—');
    expect(await stat('Average execution time')).toHaveTextContent('—');
  });

  it('sends the range to every read, costs grouped by project', async () => {
    const seen = serve();
    renderApp('/metrics?from=2026-03-01&to=2026-03-04');
    await screen.findByRole('table', { name: 'Cost per project' });
    await waitFor(() => expect(seen.length).toBeGreaterThanOrEqual(2));
    for (const u of seen) expect([u.searchParams.get('from'), u.searchParams.get('to')]).toEqual(['2026-03-01', '2026-03-04']);
    expect(seen.find((u) => u.pathname.endsWith('/costs'))?.searchParams.get('groupBy')).toBe('project');
  });
});
