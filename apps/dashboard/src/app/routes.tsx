import { Navigate, type RouteObject } from 'react-router';
import { RequireAuth } from './auth';
import { Layout, NotFound, Placeholder } from './Layout';
import { LoginPage } from './LoginPage';

export const routes: RouteObject[] = [
  { path: '/login', element: <LoginPage /> },
  {
    element: (
      <RequireAuth>
        <Layout />
      </RequireAuth>
    ),
    children: [
      { index: true, element: <Navigate to="/projects" replace /> },
      { path: 'projects', element: <Placeholder title="Projects" /> },
      { path: 'projects/:projectId/:tab?', element: <Placeholder title="Project" /> },
      { path: 'tasks/:taskId', element: <Placeholder title="Task" /> },
      { path: 'approvals', element: <Placeholder title="Approvals" /> },
      { path: 'approvals/:approvalId', element: <Placeholder title="Approval" /> },
      { path: 'runs/:runId', element: <Placeholder title="Run" /> },
    ],
  },
  { path: '*', element: <NotFound /> },
];
