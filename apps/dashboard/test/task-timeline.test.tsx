import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { TimelineItem } from '../src/api/types';
import { axeViolations } from './axe';
import { AP1, AT, boardItem, PR1, pullRequest, QA1, qaReportSummary, R1, RV1, T1, taskDetail, timelineItem } from './fixtures';
import { problem, url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

const task = () => boardItem({ id: T1, title: 'Add invoice CSV export' });
function taskRoutes(opts: { timeline?: TimelineItem[]; pr?: boolean; qa?: ReturnType<typeof qaReportSummary>[] } = {}) {
  server.use(
    http.get(url(`/api/v1/tasks/${T1}`), () => HttpResponse.json(taskDetail(task()))),
    http.get(url(`/api/v1/tasks/${T1}/timeline`), () => HttpResponse.json({ items: opts.timeline ?? [] })),
    http.get(url(`/api/v1/tasks/${T1}/pull-request`), () => (opts.pr === false ? problem(404, 'NOT_FOUND', 'Pull request not found') : HttpResponse.json(pullRequest()))),
    http.get(url(`/api/v1/tasks/${T1}/qa-reports`), () => HttpResponse.json({ items: opts.qa ?? [] })),
  );
}
const later = (min: number) => new Date(Date.parse(AT) + min * 60_000).toISOString();
const history: TimelineItem[] = [
  timelineItem(),
  timelineItem({
    id: `run:${R1}`, at: later(1), kind: 'run', actor: { type: 'system', component: 'scheduler' }, summary: 'backend-developer · implementation',
    details: { runId: R1, agentKey: 'backend-developer', purpose: 'implementation', status: 'SUCCEEDED', attempt: 1, costUsd: 0.12, finishedAt: later(5) },
  }),
  timelineItem({
    id: `review:${RV1}`, at: later(6), kind: 'review', actor: null, summary: 'code review: APPROVED',
    details: { reviewId: RV1, pullRequestId: PR1, kind: 'code', outcome: 'APPROVED', headSha: 'c'.repeat(40), stale: false, summary: 'ok' },
  }),
  timelineItem({
    id: `qa_report:${QA1}`, at: later(7), kind: 'qa_report', actor: null, summary: 'QA PASSED',
    details: { qaReportId: QA1, pullRequestId: PR1, verdict: 'PASSED', headSha: 'c'.repeat(40), stale: false, allCriteriaVerified: true },
  }),
  timelineItem({
    id: `approval_requested:${AP1}`, at: later(8), kind: 'approval_requested', actor: { type: 'system', component: 'quality' }, summary: 'Merge SHOP-1 (PR #7) at ccccccc',
    details: { approvalId: AP1, kind: 'merge', status: 'pending', boundSha: 'c'.repeat(40), decisionNote: null, mfaVerified: false },
  }),
];
const timelineEntries = async () => within(await screen.findByRole('list', { name: 'Timeline' })).findAllByRole('listitem');

describe('the task timeline (M6b Task 4)', () => {
  it('the task page shows the timeline in order with links', async () => {
    taskRoutes({ timeline: history });
    renderApp(`/tasks/${T1}`);
    await screen.findByText('code review: APPROVED');
    const entries = await timelineEntries();
    expect(entries.map((e) => e.textContent)).toEqual([
      expect.stringContaining('CREATED → PLANNING'),
      expect.stringContaining('backend-developer · implementation'),
      expect.stringContaining('code review: APPROVED'),
      expect.stringContaining('QA PASSED'),
      expect.stringContaining('Merge SHOP-1'),
    ]);
    expect(within(entries[1]!).getByRole('link')).toHaveAttribute('href', `/runs/${R1}`);
    expect(within(entries[2]!).getByRole('link')).toHaveAttribute('href', `/pull-requests/${PR1}`);
    expect(within(entries[3]!).getByRole('link')).toHaveAttribute('href', `/qa-reports/${QA1}`);
    expect(within(entries[4]!).getByRole('link')).toHaveAttribute('href', `/approvals/${AP1}`);
    expect(within(screen.getByRole('region', { name: 'Pull request' })).getByRole('link', { name: 'PR #7' })).toHaveAttribute('href', `/pull-requests/${PR1}`);
  });

  it('agent text is shown literally', async () => {
    const hostile = '<img src=x onerror=alert(1)> **bold**';
    taskRoutes({
      timeline: [timelineItem({
        id: `handoff:${R1}:0`, kind: 'handoff', actor: { type: 'agent', agent: 'backend-developer', runId: R1 }, summary: hostile,
        details: { runId: R1, toRole: 'qa', summary: hostile, details: '<script>alert(2)</script>' },
      })],
    });
    const { container } = renderApp(`/tasks/${T1}`);
    expect(await screen.findByText(hostile)).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(screen.getByText(/agent backend-developer/)).toBeInTheDocument();
  });

  it('no pull request and no QA reports show None without an error', async () => {
    taskRoutes({ pr: false, timeline: [timelineItem()] });
    renderApp(`/tasks/${T1}`);
    await timelineEntries();
    expect(await within(screen.getByRole('region', { name: 'Pull request' })).findByText('None.')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'QA reports' })).getByText('None.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('lists QA reports with links', async () => {
    taskRoutes({ qa: [qaReportSummary({ verdict: 'FAILED', bugs: 2 })] });
    renderApp(`/tasks/${T1}`);
    const table = await screen.findByRole('table', { name: 'QA reports' });
    const row = within(table).getAllByRole('row')[1]!;
    expect(row).toHaveTextContent('Failed');
    expect(row).toHaveTextContent('ccccccc');
    expect(row).toHaveTextContent('2');
    expect(within(row).getByRole('link')).toHaveAttribute('href', `/qa-reports/${QA1}`);
  });

  it('an escalation shows its question and options', async () => {
    taskRoutes({
      timeline: [timelineItem({
        id: `escalation:${R1}:0`, kind: 'escalation', actor: { type: 'agent', agent: 'backend-developer', runId: R1 }, summary: 'Which currency?',
        details: { runId: R1, severity: 'blocking', audience: 'product-owner', question: 'Which currency?', context: 'EUR or USD', options: ['EUR', 'USD'] },
      })],
    });
    renderApp(`/tasks/${T1}`);
    const [entry] = await timelineEntries();
    expect(entry).toHaveTextContent('Escalation');
    expect(entry).toHaveTextContent('Which currency?');
    expect(within(entry!).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['EUR', 'USD']);
  });

  it('has no serious accessibility violations', async () => {
    taskRoutes({ timeline: history, qa: [qaReportSummary()] });
    const { container } = renderApp(`/tasks/${T1}`);
    await screen.findByText('code review: APPROVED');
    await screen.findByRole('table', { name: 'QA reports' });
    expect(await axeViolations(container)).toEqual([]);
  });
});
