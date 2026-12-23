import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { boardItem, P1, project, taskDetail, timelineItem } from './fixtures';
import { problem, url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

const board = (items: unknown[]) => [
  http.get(url(`/api/v1/projects/${P1}`), () => HttpResponse.json(project())),
  http.get(url(`/api/v1/projects/${P1}/tasks`), () => HttpResponse.json({ items })),
];
const column = (name: string) => screen.getByRole('region', { name });
const cards = (name: string) => within(column(name)).queryAllByRole('article');
const loaded = async () => within(await screen.findByRole('region', { name: 'Ready' })).findAllByRole('article');

describe('task board (Task 6)', () => {
  it('places tasks by status and epics/stories by derived status', async () => {
    const e1 = boardItem({ kind: 'epic', title: 'Checkout', status: 'CREATED', derivedStatus: 'IN_PROGRESS' });
    const s1 = boardItem({ kind: 'story', parentId: e1.id, title: 'Pay by card', status: 'CREATED', derivedStatus: 'IN_PROGRESS' });
    const s2 = boardItem({ kind: 'story', parentId: e1.id, title: 'Refunds', status: 'CREATED', derivedStatus: 'PLANNED' });
    server.use(...board([e1, s1, s2, boardItem({ parentId: s1.id, status: 'READY' }), boardItem({ parentId: s1.id, status: 'PLANNING' }), boardItem({ parentId: s2.id, status: 'PLANNING' })]));
    renderApp(`/projects/${P1}/board`);
    await loaded();
    expect(cards('Ready')).toHaveLength(1);
    expect(cards('Planning')).toHaveLength(2);
    expect(cards('Created')).toHaveLength(0); // epics and stories are never cards
    const tree = screen.getByRole('navigation', { name: 'Epics and stories' });
    expect(within(tree).getByText('Pay by card').closest('li')).toHaveTextContent('In progress');
    expect(within(tree).getByText('Refunds').closest('li')).toHaveTextContent('Planned');
    expect(within(tree).getByText('Checkout').closest('li')).toHaveTextContent('In progress');
  });

  it('renders a hostile title as text', async () => {
    server.use(...board([boardItem({ title: '<img src=x onerror=alert(1)>' })]));
    const { container } = renderApp(`/projects/${P1}/board`);
    expect(await screen.findByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
  });

  it('opens a task with criteria, dependencies and history', async () => {
    const dep = boardItem({ title: 'Card vault' });
    const task = boardItem({ title: 'Charge the card', description: '## Notes\n\nUse the **vault**.' });
    server.use(
      http.get(url(`/api/v1/tasks/${task.id}`), () =>
        HttpResponse.json(
          taskDetail(task, {
            criteria: [
              { id: '00000000-0000-4000-8000-0000000000aa', taskId: task.id, ref: 'AC-1', text: 'Charges once', position: 1 },
              { id: '00000000-0000-4000-8000-0000000000ab', taskId: task.id, ref: 'AC-2', text: 'Declines show a reason', position: 2 },
            ],
            dependsOn: [taskDetail(dep).task],
          }),
        ),
      ),
      http.get(url(`/api/v1/tasks/${task.id}/timeline`), () =>
        HttpResponse.json({
          items: [
            timelineItem(),
            timelineItem({ id: 'transition:2', summary: 'PLANNING → READY', actor: { type: 'agent', agent: 'tech-lead', runId: 'r' }, details: { from: 'PLANNING', to: 'READY' } }),
          ],
        }),
      ),
      http.get(url(`/api/v1/tasks/${task.id}/pull-request`), () => problem(404, 'NOT_FOUND', 'Pull request not found')),
      http.get(url(`/api/v1/tasks/${task.id}/qa-reports`), () => HttpResponse.json({ items: [] })),
    );
    renderApp(`/tasks/${task.id}`);
    expect(await screen.findByRole('heading', { name: /Charge the card/ })).toBeInTheDocument();
    expect(screen.getByText('AC-1')).toBeInTheDocument();
    expect(screen.getByText('Declines show a reason')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Card vault/ })).toHaveAttribute('href', `/tasks/${dep.id}`);
    expect(screen.getByRole('heading', { name: 'Notes' })).toBeInTheDocument(); // description is Markdown
    const timeline = screen.getByRole('list', { name: 'Timeline' });
    expect(await within(timeline).findAllByRole('listitem')).toHaveLength(2);
    expect(timeline).toHaveTextContent('agent tech-lead');
  });

  it('keeps the board usable with 300 tasks', async () => {
    server.use(...board(Array.from({ length: 300 }, (_, i) => boardItem({ status: i % 2 ? 'READY' : 'PLANNING' }))));
    const { user } = renderApp(`/projects/${P1}/board`);
    await loaded();
    expect(cards('Ready')).toHaveLength(50);
    await user.click(within(column('Ready')).getByRole('button', { name: 'Show 100 more' }));
    expect(cards('Ready')).toHaveLength(150);
  });
});
