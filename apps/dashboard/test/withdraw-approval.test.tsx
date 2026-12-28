import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ApprovalDetail } from '../src/api/types';
import { axeViolations } from './axe';
import { A1, approval, planApproval, project } from './fixtures';
import { ME, url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

/** IN-141: the PO takes back an approved merge (before GitHub merges it) with a note and a fresh code. */
function serve(detail: () => ApprovalDetail, mfaEnabled = true) {
  const bodies: Record<string, unknown>[] = [];
  let current = detail();
  server.use(
    http.get(url('/api/v1/auth/me'), () => HttpResponse.json({ ...ME, user: { ...ME.user, mfaEnabled } })),
    http.get(url('/api/v1/projects'), () => HttpResponse.json({ items: [project()] })),
    http.get(url(`/api/v1/approvals/${A1}`), () => HttpResponse.json(current)),
    http.post(url(`/api/v1/approvals/${A1}/withdraw`), async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>;
      bodies.push(body);
      current = { ...current, status: 'rejected', decisionNote: body.note as string };
      return HttpResponse.json(approval({ kind: 'merge', status: 'rejected', decisionNote: body.note as string }));
    }),
  );
  return bodies;
}
const approvedMerge = () => planApproval({ kind: 'merge', status: 'approved', decidedAt: '2026-12-28T21:53:27Z', subject: null });

describe('withdrawing an approved merge (IN-141)', () => {
  it('sends the note and the code, then shows the approval as rejected', async () => {
    const bodies = serve(approvedMerge);
    const { user, container } = renderApp(`/approvals/${A1}`);
    const form = await screen.findByRole('form', { name: 'Withdraw approval' });
    await user.click(within(form).getByRole('button', { name: 'Withdraw approval' }));
    expect(within(form).getByText('Write a note: the developer works from it.')).toBeInTheDocument();
    expect(bodies).toHaveLength(0);
    await user.type(within(form).getByLabelText('Note for the developer'), 'Resolve all the comments.');
    await user.type(within(form).getByLabelText('Authenticator code'), '123456');
    await user.click(within(form).getByRole('button', { name: 'Withdraw approval' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Approval withdrawn');
    expect(bodies).toEqual([{ note: 'Resolve all the comments.', totpCode: '123456' }]);
    expect(await screen.findByText('Resolve all the comments.')).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('is offered only for an approved merge', async () => {
    serve(() => planApproval({ status: 'approved' }));
    renderApp(`/approvals/${A1}`);
    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryByRole('form', { name: 'Withdraw approval' })).not.toBeInTheDocument();
  });

  it('without two-factor it links to the setup', async () => {
    serve(approvedMerge, false);
    renderApp(`/approvals/${A1}`);
    const form = await screen.findByRole('form', { name: 'Withdraw approval' });
    expect(within(form).getByRole('link', { name: 'Set up two-factor in Settings' })).toHaveAttribute('href', '/settings#two-factor');
    expect(within(form).queryByLabelText('Authenticator code')).not.toBeInTheDocument();
  });
});
