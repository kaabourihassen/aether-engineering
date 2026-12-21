import { render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { App } from '../src/app/App';
import { makeQueryClient } from '../src/app/queryClient';
import { routes } from '../src/app/routes';

/** Renders the whole app at `path` (real routes, auth and client; the network is MSW). */
export function renderApp(path: string) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const queryClient = makeQueryClient({ retryDelayMs: () => 20 });
  const view = render(<App router={router} queryClient={queryClient} />);
  return { ...view, router, queryClient, user: userEvent.setup() };
}
