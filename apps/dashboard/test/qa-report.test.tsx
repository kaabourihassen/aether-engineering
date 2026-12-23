import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { QaReportDetail, TestRunDetail } from '../src/api/types';
import { axeViolations } from './axe';
import { PR1, QA1, qaReportDetail, T1, TR1, testRunDetail } from './fixtures';
import { url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

const qaRoute = (d: QaReportDetail = qaReportDetail()) => server.use(http.get(url(`/api/v1/qa-reports/${QA1}`), () => HttpResponse.json(d)));
const runRoute = (d: TestRunDetail = testRunDetail()) => server.use(http.get(url(`/api/v1/test-runs/${TR1}`), () => HttpResponse.json(d)));

describe('QA reports and test runs (M6b Task 5)', () => {
  it('the QA report shows scenarios and bug reports with test run links', async () => {
    qaRoute(qaReportDetail({
      verdict: 'FAILED', bugs: 1,
      bugReports: [{ id: '00000000-0000-4000-8000-000000000c01', title: '<b>No header</b>', severity: 'HIGH', body: {}, testRunId: TR1, status: 'open', reproduced: true, reproductionTestRunId: null, createdAt: '2026-12-20T10:00:00.000Z' }],
    }));
    const { container } = renderApp(`/qa-reports/${QA1}`);
    expect(await screen.findByRole('heading', { name: 'QA report — Failed' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Task/ })).toHaveAttribute('href', `/tasks/${T1}`);
    expect(screen.getByRole('link', { name: /PR/ })).toHaveAttribute('href', `/pull-requests/${PR1}`);
    const scenarios = screen.getByRole('table', { name: 'Scenarios' });
    expect(within(scenarios).getAllByRole('row')[1]).toHaveTextContent('header row');
    expect(within(scenarios).getByRole('link', { name: 'Test run' })).toHaveAttribute('href', `/test-runs/${TR1}`);
    const bugs = screen.getByRole('table', { name: 'Bug reports' });
    expect(within(bugs).getByText('<b>No header</b>')).toBeInTheDocument();
    expect(within(bugs).getAllByRole('row')[1]).toHaveTextContent('Yes');
    expect(container.querySelector('b')).toBeNull();
  });

  it('a report without scenarios shows None', async () => {
    qaRoute(qaReportDetail({ report: {} }));
    renderApp(`/qa-reports/${QA1}`);
    const section = await screen.findByRole('region', { name: 'Scenarios' });
    expect(within(section).getByText('None.')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Bug reports' })).getByText('None.')).toBeInTheDocument();
  });

  it("the test run page shows the run's facts and artifacts metadata", async () => {
    runRoute();
    renderApp(`/test-runs/${TR1}`);
    expect(await screen.findByRole('heading', { name: 'Test run — unit' })).toBeInTheDocument();
    expect(screen.getByText('npm test')).toBeInTheDocument();
    expect(screen.getByText('aether/sandbox-node:0.1.0')).toBeInTheDocument();
    const row = within(screen.getByRole('table', { name: 'Artifacts' })).getAllByRole('row')[1]!;
    expect(row).toHaveTextContent('stdout');
    expect(row).toHaveTextContent('text/plain');
    expect(row).toHaveTextContent('2,048');
    expect(row).toHaveTextContent('eeeeeeeeeeee');
    expect(row).toHaveTextContent('Yes'); // redacted
    expect(screen.getByRole('link', { name: /Task/ })).toHaveAttribute('href', `/tasks/${T1}`);
  });

  it('has no serious accessibility violations', async () => {
    qaRoute();
    runRoute();
    const qa = renderApp(`/qa-reports/${QA1}`);
    await screen.findByRole('table', { name: 'Scenarios' });
    expect(await axeViolations(qa.container)).toEqual([]);
    qa.unmount();
    const tr = renderApp(`/test-runs/${TR1}`);
    await screen.findByRole('table', { name: 'Artifacts' });
    expect(await axeViolations(tr.container)).toEqual([]);
  });
});
