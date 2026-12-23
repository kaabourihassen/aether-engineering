import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { PullRequestDetail, ReviewWithFindings } from '../src/api/types';
import { axeViolations } from './axe';
import { PR1, pullRequestDetail, review, securityFinding, T1 } from './fixtures';
import { url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

function prRoutes(detail: PullRequestDetail = pullRequestDetail(), reviews: ReviewWithFindings[] = [review()]) {
  server.use(
    http.get(url(`/api/v1/pull-requests/${PR1}`), () => HttpResponse.json(detail)),
    http.get(url(`/api/v1/pull-requests/${PR1}/reviews`), () => HttpResponse.json({ items: reviews })),
    http.get(url(`/api/v1/pull-requests/${PR1}/diff`), () => HttpResponse.json({ diff: 'diff --git a/src/export.ts b/src/export.ts\n+export const csv = 1;\n', truncated: false })),
  );
}
const chainRow = (name: string) => within(screen.getByRole('list', { name: 'Evidence chain' })).getByText(name).closest('li')!;

describe('the pull request page (M6b Task 4)', () => {
  it('the evidence chain marks what is missing', async () => {
    prRoutes();
    renderApp(`/pull-requests/${PR1}`);
    expect(await screen.findByRole('heading', { name: /PR #7/ })).toBeInTheDocument();
    expect(chainRow('Code review')).toHaveTextContent('Satisfied');
    expect(chainRow('Security review')).toHaveTextContent('Not required');
    expect(chainRow('QA')).toHaveTextContent('Satisfied');
    expect(chainRow('Tests at head')).toHaveTextContent('Satisfied');
    expect(chainRow('CI')).toHaveTextContent('Satisfied');
    expect(chainRow('Merge approval')).toHaveTextContent('Missing');
    expect(screen.getByRole('link', { name: 'SHOP-1 Add invoice CSV export' })).toHaveAttribute('href', `/tasks/${T1}`);
    expect(screen.getByRole('link', { name: 'GitHub' })).toHaveAttribute('href', 'https://github.com/acme/shop/pull/7');
  });

  it('a required security review that blocks shows as missing, with its reasons', async () => {
    const d = pullRequestDetail();
    prRoutes({
      ...d, securityRequired: true, securityReasons: ['auth'],
      evidence: { ...d.evidence, security: { id: d.evidence.review!.id, outcome: 'BLOCK', summary: 'x', createdAt: d.createdAt, blockingFindings: 1, openBlockingFindings: 1 }, missing: ['security', 'approval'] },
    });
    renderApp(`/pull-requests/${PR1}`);
    await screen.findByRole('list', { name: 'Evidence chain' });
    expect(chainRow('Security review')).toHaveTextContent('Missing');
    expect(chainRow('Security review')).toHaveTextContent('1 open blocking');
    expect(screen.getByText(/auth/)).toBeInTheDocument();
  });

  it('reviews list their findings, security findings included', async () => {
    prRoutes(pullRequestDetail(), [
      review({ id: '00000000-0000-4000-8000-000000000302', kind: 'security', outcome: 'BLOCK', summary: 'An injection', securityFindings: [securityFinding()] }),
      review({ findings: [{ id: '00000000-0000-4000-8000-000000000303', severity: 'MEDIUM', category: 'correctness', file: 'src/export.ts', line: 3, title: 'No quoting', rationale: 'a,b breaks', suggestion: null, blocking: false, status: 'open', resolvedInSha: null, resolutionNote: null }] }),
    ]);
    renderApp(`/pull-requests/${PR1}`);
    expect(await screen.findByRole('heading', { name: 'Security review — Block' })).toBeInTheDocument();
    const tables = screen.getAllByRole('table', { name: /Findings of review/ });
    expect(tables).toHaveLength(2);
    expect(tables[0]).toHaveTextContent('SQL injection');
    expect(tables[0]).toHaveTextContent('src/db.ts:12');
    expect(tables[1]).toHaveTextContent('No quoting');
    expect(tables[1]).toHaveTextContent('No'); // not blocking
    expect(screen.getByText('An injection')).toBeInTheDocument();
  });

  it('final review: a triaged HIGH is not shown as blocking', async () => {
    prRoutes(pullRequestDetail(), [review({ kind: 'security', outcome: 'PASS', securityFindings: [securityFinding({ status: 'false_positive' })] })]);
    renderApp(`/pull-requests/${PR1}`);
    const [table] = await screen.findAllByRole('table', { name: /Findings of review/ });
    const row = within(table!).getAllByRole('row')[1]!;
    expect(row).toHaveTextContent('False positive');
    expect(within(row).getAllByRole('cell')[3]).toHaveTextContent('No');
  });

  it('show diff fetches and shows the diff', async () => {
    prRoutes();
    const { user, container } = renderApp(`/pull-requests/${PR1}`);
    await user.click(await screen.findByRole('button', { name: 'Show diff' }));
    expect(await screen.findByText(/diff --git a\/src\/export.ts/)).toBeInTheDocument();
    expect(container.querySelector('pre.diff')).not.toBeNull();
  });

  it('a non-https GitHub url is not linked', async () => {
    prRoutes(pullRequestDetail({ url: 'javascript:alert(1)' }));
    renderApp(`/pull-requests/${PR1}`);
    await screen.findByRole('heading', { name: /PR #7/ });
    expect(screen.queryByRole('link', { name: 'GitHub' })).toBeNull();
  });

  it('has no serious accessibility violations', async () => {
    prRoutes();
    const { container } = renderApp(`/pull-requests/${PR1}`);
    await screen.findByRole('list', { name: 'Evidence chain' });
    await screen.findByRole('heading', { name: /Code review —/ });
    expect(await axeViolations(container)).toEqual([]);
  });
});
