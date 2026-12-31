import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ApprovalDetail } from '../src/api/types';
import { axeViolations } from './axe';
import { A1, adrApproval, approval, planApproval, project, R1 } from './fixtures';
import { ME, problem, url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

/** Serves one approval; `decide` answers approve/reject and records each request body. */
function serve(detail: () => ApprovalDetail, decide: (kind: 'approve' | 'reject', body: Record<string, unknown>) => Response | Promise<Response>) {
  const bodies: { kind: string; body: Record<string, unknown> }[] = [];
  server.use(
    http.get(url('/api/v1/projects'), () => HttpResponse.json({ items: [project()] })),
    http.get(url(`/api/v1/approvals/${A1}`), () => HttpResponse.json(detail())),
    ...(['approve', 'reject'] as const).map((kind) =>
      http.post(url(`/api/v1/approvals/${A1}/${kind}`), async ({ request }) => {
        const text = await request.text();
        const body = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
        bodies.push({ kind, body });
        return decide(kind, body);
      }),
    ),
  );
  return bodies;
}

describe('approval centre (Task 7)', () => {
  it('lists pending approvals with project and kind', async () => {
    server.use(
      http.get(url('/api/v1/projects'), () => HttpResponse.json({ items: [project()] })),
      http.get(url('/api/v1/approvals'), () => HttpResponse.json({ items: [approval(), approval({ id: '00000000-0000-4000-8000-0000000000d2', kind: 'architecture', summary: 'ADR: Use Postgres' })] })),
    );
    renderApp('/approvals');
    const table = await screen.findByRole('table', { name: 'Approvals' });
    expect(await within(table).findByRole('link', { name: 'ADR: Use Postgres' })).toHaveAttribute('href', '/approvals/00000000-0000-4000-8000-0000000000d2');
    expect(table).toHaveTextContent('Plan');
    expect(table).toHaveTextContent('ADR');
    expect(table).toHaveTextContent('SHOP');
    expect(screen.getByRole('link', { name: /Approvals 2/ })).toBeInTheDocument(); // the nav's pending count
  });

  it('reviews a plan and approves it once', async () => {
    let current = planApproval();
    const bodies = serve(() => current, () => {
      current = { ...current, status: 'approved' };
      return HttpResponse.json(approval({ status: 'approved' }));
    });
    const { router, user } = renderApp(`/approvals/${A1}`);
    expect(await screen.findByText('Manage products')).toBeInTheDocument();
    expect(within(screen.getByRole('table', { name: 'Traceability' })).getByText('REQ-1')).toBeInTheDocument();
    expect(screen.getByText('Which email provider should send the confirmations?')).toBeInTheDocument();
    await user.dblClick(screen.getByRole('button', { name: 'Approve' }));
    await screen.findByRole('table', { name: 'Approvals' });
    expect(bodies).toEqual([{ kind: 'approve', body: {} }]);
    expect(router.state.location.pathname).toBe('/approvals');
  });

  it('requires a note to reject', async () => {
    const bodies = serve(() => planApproval(), () => HttpResponse.json(approval({ status: 'rejected' })));
    const { user } = renderApp(`/approvals/${A1}`);
    await user.click(await screen.findByRole('button', { name: 'Reject' }));
    expect(await screen.findByText(/write a note/i)).toBeInTheDocument();
    expect(bodies).toEqual([]);
    await user.type(screen.getByLabelText(/Note/), 'Split S4 into two stories');
    await user.click(screen.getByRole('button', { name: 'Reject' }));
    await screen.findByRole('table', { name: 'Approvals' });
    expect(bodies).toEqual([{ kind: 'reject', body: { note: 'Split S4 into two stories' } }]);
  });

  it('shows the current state when the approval was already decided', async () => {
    let current = planApproval();
    serve(() => current, () => {
      current = { ...current, status: 'superseded' };
      return problem(409, 'INVALID_TRANSITION', 'Conflict', 'Approval is already superseded');
    });
    const { user } = renderApp(`/approvals/${A1}`);
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Approval is already superseded');
    expect(await screen.findByText('Superseded')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('asks for a TOTP code on MFA_REQUIRED and retries with it', async () => {
    server.use(http.get(url('/api/v1/auth/me'), () => HttpResponse.json({ ...ME, user: { ...ME.user, mfaEnabled: true } })));
    const bodies = serve(() => planApproval({ kind: 'merge' }), (_k, body) =>
      body.totpCode ? HttpResponse.json(approval({ status: 'approved' })) : problem(401, 'MFA_REQUIRED', 'TOTP required', 'TOTP code required for this decision'),
    );
    const { user } = renderApp(`/approvals/${A1}`);
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    await user.type(await screen.findByLabelText('Authenticator code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    await screen.findByRole('table', { name: 'Approvals' });
    expect(bodies.map((b) => b.body)).toEqual([{}, { totpCode: '123456' }]);
  });

  it('shows the reason when the user may not decide', async () => {
    serve(() => planApproval(), () => problem(403, 'FORBIDDEN', 'Forbidden', 'Only the owner may decide approvals'));
    const { router, user } = renderApp(`/approvals/${A1}`);
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Only the owner may decide approvals');
    expect(router.state.location.pathname).toBe(`/approvals/${A1}`);
  });

  it('recovers when another tab logged in again (stale CSRF token): refreshes the token and retries once', async () => {
    const tokens: (string | null)[] = [];
    let meCalls = 0;
    server.use(
      // The page loads with token 1; by the time the PO decides, another tab's login has rotated it to token 2.
      http.get(url('/api/v1/auth/me'), () => HttpResponse.json({ ...ME, csrfToken: meCalls++ === 0 ? 'csrf-token-1' : 'csrf-token-2' })),
    );
    serve(() => planApproval(), () => HttpResponse.json(approval({ status: 'approved' })));
    server.use(
      http.post(url(`/api/v1/approvals/${A1}/approve`), ({ request }) => {
        const token = request.headers.get('x-csrf-token');
        tokens.push(token);
        return token === 'csrf-token-2' ? HttpResponse.json(approval({ status: 'approved' })) : problem(403, 'FORBIDDEN', 'Forbidden', 'Missing or invalid CSRF token');
      }),
    );
    const { router, user } = renderApp(`/approvals/${A1}`);
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    await screen.findByRole('table', { name: 'Approvals' });
    expect(tokens).toEqual(['csrf-token-1', 'csrf-token-2']);
    expect(router.state.location.pathname).toBe('/approvals');
  });

  it('renders an ADR inert', async () => {
    serve(() => adrApproval('# ADR: Use Postgres\n\n<script>alert(1)</script>\n\n## Decision\n\nPostgres.'), () => HttpResponse.json(approval()));
    const { container } = renderApp(`/approvals/${A1}`);
    expect(await screen.findByRole('heading', { name: 'Decision' })).toBeInTheDocument();
    expect(container.querySelector('script')).toBeNull();
  });

  it('has no axe violations on the approval page', async () => {
    serve(() => planApproval(), () => HttpResponse.json(approval()));
    const { container } = renderApp(`/approvals/${A1}`);
    await screen.findByText('Manage products');
    expect(await axeViolations(container)).toEqual([]);
  });
  describe('revising an approved ADR (IN-128)', () => {
    const revisions = () => {
      const bodies: Record<string, unknown>[] = [];
      server.use(
        http.post(url(`/api/v1/approvals/${A1}/revise`), async ({ request }) => {
          bodies.push((await request.json()) as Record<string, unknown>);
          return HttpResponse.json({ runId: '00000000-0000-4000-8000-0000000000e1' }, { status: 202 });
        }),
      );
      return bodies;
    };
    const approved = (status: string) => adrApproval('## Decision\n\nFastify.', {
      status: 'approved', subject: { type: 'memory_document', kind: 'adr', title: 'ADR: Use Postgres', status, bodyMd: '## Decision\n\nFastify.' },
    });

    it('asks the Tech Lead to revise an approved ADR, once, with a note', async () => {
      serve(() => approved('active'), () => HttpResponse.json(approval()));
      const bodies = revisions();
      const { user } = renderApp(`/approvals/${A1}`);
      const button = await screen.findByRole('button', { name: 'Ask the Tech Lead to revise' });
      expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
      await user.click(button);
      expect(await screen.findByText(/say what should change/i)).toBeInTheDocument();
      expect(bodies).toEqual([]);
      await user.type(screen.getByLabelText('What should change?'), 'Use Express, not Fastify');
      await user.dblClick(screen.getByRole('button', { name: 'Ask the Tech Lead to revise' }));
      expect(await screen.findByRole('status')).toHaveTextContent('The Tech Lead is revising this decision');
      expect(bodies).toEqual([{ note: 'Use Express, not Fastify' }]);
    });

    it('does not offer to revise an ADR that was already replaced', async () => {
      serve(() => approved('superseded'), () => HttpResponse.json(approval()));
      renderApp(`/approvals/${A1}`);
      expect(await screen.findByRole('heading', { name: 'Decision' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Ask the Tech Lead to revise' })).not.toBeInTheDocument();
    });

    it('shows a proposed revision with each task change before and after', async () => {
      const revision = {
        supersedesDocumentId: '00000000-0000-4000-8000-0000000000f1', approvalId: '00000000-0000-4000-8000-0000000000f2', runId: R1,
        feedback: 'Use Express, not Fastify', adr: {},
        taskChanges: [{
          taskId: '00000000-0000-4000-8000-0000000000f3', key: 'LW-86', title: 'Session middleware for Express', objective: 'Verify the cookie in Express.',
          acceptanceCriteria: ['401 without a cookie'], reason: 'Express replaces Fastify',
          before: { title: 'Session Fastify plugin', objective: 'Verify the cookie in a Fastify plugin.', acceptanceCriteria: ['401 without a cookie'] },
        }],
      };
      serve(() => adrApproval('## Decision\n\nExpress.', { details: { revision } }), () => HttpResponse.json(approval()));
      const { container } = renderApp(`/approvals/${A1}`);
      const changes = await screen.findByRole('table', { name: 'Task changes' });
      expect(changes).toHaveTextContent('LW-86');
      expect(changes).toHaveTextContent('Session Fastify plugin');
      expect(changes).toHaveTextContent('Session middleware for Express');
      expect(changes).toHaveTextContent('Express replaces Fastify');
      expect(screen.getByText('Use Express, not Fastify')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
      expect(await axeViolations(container)).toEqual([]);
    });
  });

  it('shows a workflow change with each file and the diff, inert (IN-163)', async () => {
    const details = {
      operation: 'workflow_change', taskKey: 'LW-73', headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40),
      files: [{ path: '.github/workflows/ci.yml', change: 'added', blobSha: 'c'.repeat(40), content: 'on: push\njobs:\n  test: {}\n<script>x</script>\n', truncated: false }],
      diff: '+on: push\n', diffTruncated: false,
    };
    serve(() => ({ ...approval({ kind: 'sensitive_operation', subjectType: 'task', summary: 'Workflow change in LW-73: .github/workflows/ci.yml', details }), subject: null }), () => HttpResponse.json(approval()));
    const { container } = renderApp(`/approvals/${A1}`);
    const review = await screen.findByRole('region', { name: 'Workflow change' });
    expect(review).toHaveTextContent('.github/workflows/ci.yml');
    expect(review).toHaveTextContent('added');
    expect(review).toHaveTextContent('<script>x</script>');
    expect(within(review).getByLabelText('Diff')).toHaveTextContent('+on: push');
    expect(container.querySelector('script')).toBeNull();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
  });
});
