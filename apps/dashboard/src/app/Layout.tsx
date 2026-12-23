import { useQuery } from '@tanstack/react-query';
import { NavLink, Outlet } from 'react-router';
import { api, unwrap } from '../api/client';
import { pendingApprovalsKey } from '../features/approvals/kinds';
import { useAuth } from './auth';

export function Layout() {
  const auth = useAuth();
  const pending = useQuery({
    queryKey: pendingApprovalsKey,
    queryFn: () => unwrap(api.GET('/api/v1/approvals', { params: { query: { status: 'pending' } } })),
    refetchInterval: 5000,
  });
  const count = pending.data?.items.length ?? 0;
  return (
    <div className="shell">
      <header className="topbar">
        <span className="brand">Aether</span>
        <nav aria-label="Main">
          <NavLink to="/overview">Overview</NavLink>
          <NavLink to="/projects">Projects</NavLink>
          <NavLink to="/agents">Agents</NavLink>
          <NavLink to="/costs">Costs</NavLink>
          <NavLink to="/metrics">Quality</NavLink>
          <NavLink to="/approvals">
            Approvals
            {count ? (
              <>
                {' '}
                <span className="badge badge-warn">{count}</span>
              </>
            ) : null}
          </NavLink>
          <NavLink to="/dead-letters">Dead letters</NavLink>
          <NavLink to="/settings">Settings</NavLink>
        </nav>
        <div className="user">
          <span>{auth.user?.displayName}</span>
          <button type="button" className="link" onClick={() => void auth.logout()}>
            Log out
          </button>
        </div>
      </header>
      <main className="content">
        <Outlet />
      </main>
    </div>
  );
}

export function Placeholder({ title }: { title: string }) {
  return <h1>{title}</h1>;
}

export function NotFound() {
  return (
    <main className="content">
      <h1>Not found</h1>
      <p>
        <a href="/projects">Back to projects</a>
      </p>
    </main>
  );
}
