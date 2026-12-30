import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { BoardItem } from '../src/api/types';
import { axeViolations } from './axe';
import { boardItem, T1, taskDetail } from './fixtures';
import { ME, problem, url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

const blocked = () =>
  boardItem({ id: T1, title: 'Root npm workspace', status: 'BLOCKED', statusBeforeBlock: 'IN_PROGRESS', blockedReason: 'implementation run NEEDS_HUMAN: POLICY_DENIALS', version: 8 });

function serveTask(current: () => BoardItem) {
  server.use(
    http.get(url(`/api/v1/tasks/${T1}`), () => HttpResponse.json(taskDetail(current()))),
    http.get(url(`/api/v1/tasks/${T1}/timeline`), () => HttpResponse.json({ items: [] })),
    http.get(url(`/api/v1/tasks/${T1}/pull-request`), () => problem(404, 'NOT_FOUND', 'Pull request not found')),
    http.get(url(`/api/v1/tasks/${T1}/qa-reports`), () => HttpResponse.json({ items: [] })),
  );
}

describe('unblocking a task (IN-132)', () => {
  it('the owner unblocks a blocked task back to the status it had, with a reason and the task version', async () => {
    let current = blocked();
    let sent: { body: unknown; ifMatch: string | null } | null = null;
    serveTask(() => current);
    server.use(
      http.post(url(`/api/v1/tasks/${T1}/transitions`), async ({ request }) => {
        sent = { body: await request.json(), ifMatch: request.headers.get('if-match') };
        current = { ...current, status: 'IN_PROGRESS', statusBeforeBlock: null, blockedReason: null, version: 9 };
        return HttpResponse.json(current);
      }),
    );
    const { user, container } = renderApp(`/tasks/${T1}`);
    const form = await screen.findByRole('form', { name: 'Unblock task' });
    expect(within(form).getByText(/back to In progress/i)).toBeInTheDocument();
    await user.type(within(form).getByLabelText('Why unblock it?'), 'Retry after the platform fixes');
    await user.click(within(form).getByRole('button', { name: 'Unblock' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Unblocked: the task is In progress again.');
    expect(sent).toEqual({ body: { to: 'IN_PROGRESS', reason: 'Retry after the platform fixes' }, ifMatch: '"8"' });
    expect(screen.queryByRole('form', { name: 'Unblock task' })).not.toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('a task blocked after its PR can be sent back to the developer with the note (IN-159)', async () => {
    let current = boardItem({ id: T1, title: 'Root npm workspace', status: 'BLOCKED', statusBeforeBlock: 'QA_IN_PROGRESS', blockedReason: 'QA run FAILED: QA_NEEDS_DECISION', version: 8 });
    let sent: unknown = null;
    serveTask(() => current);
    server.use(
      http.post(url(`/api/v1/tasks/${T1}/transitions`), async ({ request }) => {
        sent = await request.json();
        current = { ...current, status: 'CHANGES_REQUESTED', statusBeforeBlock: null, blockedReason: null, version: 9 };
        return HttpResponse.json(current);
      }),
    );
    const { user } = renderApp(`/tasks/${T1}`);
    const form = await screen.findByRole('form', { name: 'Unblock task' });
    const back = within(form).getByRole('button', { name: 'Send back to the developer' });
    expect(back).toBeDisabled(); // the note is what the developer acts on
    await user.type(within(form).getByLabelText('Why unblock it?'), 'AC-3: add a subprocess test');
    await user.click(back);
    expect(await screen.findByRole('status')).toHaveTextContent('Sent back: the task is Changes requested.');
    expect(sent).toEqual({ to: 'CHANGES_REQUESTED', reason: 'AC-3: add a subprocess test' });
  });

  it('is not offered before the PR, nor for an escalation', async () => {
    serveTask(blocked);
    renderApp(`/tasks/${T1}`);
    const form = await screen.findByRole('form', { name: 'Unblock task' });
    expect(within(form).queryByRole('button', { name: 'Send back to the developer' })).not.toBeInTheDocument();
  });

  it('shows the refusal when the task changed meanwhile', async () => {
    serveTask(blocked);
    server.use(http.post(url(`/api/v1/tasks/${T1}/transitions`), () => problem(409, 'VERSION_CONFLICT', 'The task changed; reload it')));
    const { user } = renderApp(`/tasks/${T1}`);
    const form = await screen.findByRole('form', { name: 'Unblock task' });
    await user.click(within(form).getByRole('button', { name: 'Unblock' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The task changed; reload it');
  });

  it('is not offered to a maintainer', async () => {
    server.use(http.get(url('/api/v1/auth/me'), () => HttpResponse.json({ ...ME, user: { ...ME.user, role: 'maintainer' } })));
    serveTask(blocked);
    renderApp(`/tasks/${T1}`);
    await screen.findByRole('heading', { name: /Root npm workspace/ });
    expect(screen.queryByRole('form', { name: 'Unblock task' })).not.toBeInTheDocument();
  });

  it('is not offered for a task that is not blocked', async () => {
    serveTask(() => boardItem({ id: T1, title: 'Root npm workspace', status: 'READY' }));
    renderApp(`/tasks/${T1}`);
    await screen.findByRole('heading', { name: /Root npm workspace/ });
    expect(screen.queryByRole('form', { name: 'Unblock task' })).not.toBeInTheDocument();
  });
});
