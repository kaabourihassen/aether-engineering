import { Navigate, type RouteObject } from 'react-router';
import { RequireAuth } from './auth';
import { Layout, NotFound } from './Layout';
import { LoginPage } from './LoginPage';
import { ProjectPage } from '../features/projects/ProjectPage';
import { ProjectsPage } from '../features/projects/ProjectsPage';
import { TaskPage } from '../features/tasks/TaskPage';
import { ApprovalPage } from '../features/approvals/ApprovalPage';
import { ApprovalsPage } from '../features/approvals/ApprovalsPage';
import { RunPage } from '../features/runs/RunPage';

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
      { path: 'projects', element: <ProjectsPage /> },
      { path: 'projects/:projectId/:tab?', element: <ProjectPage /> },
      { path: 'tasks/:taskId', element: <TaskPage /> },
      { path: 'approvals', element: <ApprovalsPage /> },
      { path: 'approvals/:approvalId', element: <ApprovalPage /> },
      { path: 'runs/:runId', element: <RunPage /> },
    ],
  },
  { path: '*', element: <NotFound /> },
];
