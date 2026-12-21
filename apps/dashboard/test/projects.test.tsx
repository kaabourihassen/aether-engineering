import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { axeViolations } from './axe';
import { P1, P2, project, requirementDoc } from './fixtures';
import { problem, url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

const projectRoutes = (id: string, docs: unknown[] = []) => [
  http.get(url(`/api/v1/projects/${id}`), () => HttpResponse.json(project({ id }))),
  http.get(url(`/api/v1/projects/${id}/requirements`), () => HttpResponse.json({ items: docs })),
];

describe('projects and requirements (Task 5)', () => {
  it('creates a project and opens it', async () => {
    let body: unknown;
    server.use(
      http.get(url('/api/v1/projects'), () => HttpResponse.json({ items: [project()] })),
      http.post(url('/api/v1/projects'), async ({ request }) => {
        body = await request.json();
        return HttpResponse.json(project({ id: P2, key: 'CART', name: 'Cart' }), { status: 201 });
      }),
      ...projectRoutes(P2),
    );
    const { router, user } = renderApp('/projects');
    expect(await screen.findByRole('link', { name: /SHOP/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'New project' }));
    await user.type(screen.getByLabelText('Key'), 'CART');
    await user.type(screen.getByLabelText('Name'), 'Cart');
    await user.click(screen.getByRole('button', { name: 'Create project' }));
    await screen.findByRole('tab', { name: 'Requirements' });
    // The new project's page has loaded (no request left in flight to leak into the next test).
    expect(await screen.findByText(/No requirements yet/)).toBeInTheDocument();
    expect(body).toEqual({ key: 'CART', name: 'Cart' });
    expect(router.state.location.pathname).toBe(`/projects/${P2}`);
  });

  it('shows a validation error next to its field', async () => {
    server.use(
      http.get(url('/api/v1/projects'), () => HttpResponse.json({ items: [] })),
      http.post(url('/api/v1/projects'), () => problem(400, 'VALIDATION_FAILED', 'Validation failed', undefined, [{ path: 'key', message: 'must match ^[A-Z][A-Z0-9]{1,9}$' }])),
    );
    const { user } = renderApp('/projects');
    await user.click(await screen.findByRole('button', { name: 'New project' }));
    await user.type(screen.getByLabelText('Key'), 'bad key');
    await user.type(screen.getByLabelText('Name'), 'x');
    await user.click(screen.getByRole('button', { name: 'Create project' }));
    expect(await screen.findByText('must match ^[A-Z][A-Z0-9]{1,9}$')).toBeInTheDocument();
    expect(screen.getByLabelText('Key')).toHaveAccessibleDescription(/must match/);
  });

  it('writes, previews and submits requirements', async () => {
    const posted: unknown[] = [];
    let docs = [] as ReturnType<typeof requirementDoc>[];
    let submits = 0;
    server.use(
      http.get(url(`/api/v1/projects/${P1}`), () => HttpResponse.json(project())),
      http.get(url(`/api/v1/projects/${P1}/requirements`), () => HttpResponse.json({ items: docs })),
      http.post(url(`/api/v1/projects/${P1}/requirements`), async ({ request }) => {
        posted.push(await request.json());
        docs = [requirementDoc({ title: 'Shop', bodyMd: '# Shop' })];
        return HttpResponse.json(docs[0], { status: 201 });
      }),
      http.post(url(`/api/v1/projects/${P1}/requirements/1/submit`), () => {
        submits++;
        return problem(400, 'VALIDATION_FAILED', 'Validation failed', undefined, [{ path: 'bodyMd', message: 'names no requirement ids: tag each requirement REQ-<n> (IN-30)' }]);
      }),
    );
    const { user } = renderApp(`/projects/${P1}/requirements`);
    await user.click(await screen.findByRole('button', { name: 'New revision' }));
    expect(screen.getByText(/REQ-1/)).toBeInTheDocument(); // the hint names the convention
    await user.type(screen.getByLabelText('Title'), 'Shop');
    await user.type(screen.getByLabelText('Requirements (Markdown)'), '# Shop');
    expect(within(screen.getByRole('region', { name: 'Preview' })).getByRole('heading', { name: 'Shop' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(posted).toEqual([{ title: 'Shop', bodyMd: '# Shop' }]);
    await user.click(await screen.findByRole('button', { name: 'Submit revision 1' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('names no requirement ids');
    expect(submits).toBe(1);
  });

  it('has no axe violations on the project page', async () => {
    server.use(...projectRoutes(P1, [requirementDoc({ status: 'submitted' })]));
    const { container } = renderApp(`/projects/${P1}`);
    await screen.findByText('Shop requirements');
    expect(await axeViolations(container)).toEqual([]);
  });
});
