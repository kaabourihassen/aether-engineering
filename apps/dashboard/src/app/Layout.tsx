import { NavLink, Outlet } from 'react-router';
import { useAuth } from './auth';

export function Layout() {
  const auth = useAuth();
  return (
    <div className="shell">
      <header className="topbar">
        <span className="brand">Aether</span>
        <nav aria-label="Main">
          <NavLink to="/projects">Projects</NavLink>
          <NavLink to="/approvals">Approvals</NavLink>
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
