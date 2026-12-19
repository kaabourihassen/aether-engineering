import { screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { P1, PLAN1, planSummary, project } from './fixtures';
import { problem, url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

const base = (plans: () => unknown[]) => [
  http.get(url(`/api/v1/projects/${P1}`), () => HttpResponse.json(project())),
  http.get(url(`/api/v1/projects/${P1}/plans`), () => HttpResponse.json({ items: plans() })),
];

describe('plans (Task 5)', () => {
  it('shows plan progress and resumes a stopped plan', async () => {
    let resumed = false;
    server.use(
      ...base(() => [
        resumed
          ? planSummary({ architecture: 'running', tlRunning: true })
          : planSummary({ architecture: 'failed', tlRunning: false, canResume: true, lastFailure: { action: 'architecture.failed', at: '2026-12-20T10:00:00.000Z' } }),
      ]),
      http.post(url(`/api/v1/projects/${P1}/plans/${PLAN1}/resume`), () => {
        resumed = true;
        return HttpResponse.json({ planId: PLAN1, step: 'architecture', runId: '00000000-0000-4000-8000-0000000000e1' });
      }),
    );
    const { user } = renderApp(`/projects/${P1}/plans`);
    expect(await screen.findByText('Architecture failed')).toBeInTheDocument();
    expect(screen.getByText('0 / 6')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Resume' }));
    expect(await screen.findByText('Architecture in progress')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument();
  });

  it('offers no resume while the plan is progressing', async () => {
    server.use(...base(() => [planSummary()]));
    renderApp(`/projects/${P1}/plans`);
    expect(await screen.findByText('Architecture in progress')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument();
  });

  it('shows why a resume was refused', async () => {
    server.use(
      ...base(() => [planSummary({ architecture: 'failed', tlRunning: false, canResume: true, lastFailure: { action: 'architecture.failed', at: '2026-12-20T10:00:00.000Z' } })]),
      http.post(url(`/api/v1/projects/${P1}/plans/${PLAN1}/resume`), () => problem(409, 'POLICY_DENIED', 'Conflict', 'The tech-lead agent is disabled: enable it to resume the plan')),
    );
    const { user } = renderApp(`/projects/${P1}/plans`);
    await user.click(await screen.findByRole('button', { name: 'Resume' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The tech-lead agent is disabled');
  });
});
