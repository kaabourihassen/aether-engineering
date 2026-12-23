import { Navigate, type RouteObject } from 'react-router';
import { RequireAuth } from './auth';
import { Layout, NotFound } from './Layout';
import { LoginPage } from './LoginPage';
import { ProjectPage } from '../features/projects/ProjectPage';
import { ProjectsPage } from '../features/projects/ProjectsPage';
import { TaskPage } from '../features/tasks/TaskPage';
import { PullRequestPage } from '../features/pull-requests/PullRequestPage';
import { QaReportPage } from '../features/qa/QaReportPage';
import { TestRunPage } from '../features/qa/TestRunPage';
import { ApprovalPage } from '../features/approvals/ApprovalPage';
import { ApprovalsPage } from '../features/approvals/ApprovalsPage';
import { RunPage } from '../features/runs/RunPage';
import { AgentPage } from '../features/agents/AgentPage';
import { AgentsPage } from '../features/agents/AgentsPage';
import { OverviewPage } from '../features/overview/OverviewPage';
import { CostsPage } from '../features/costs/CostsPage';
import { QualityMetricsPage } from '../features/metrics/QualityMetricsPage';
import { DeadLettersPage } from '../features/operations/DeadLettersPage';
import { SettingsPage } from '../features/operations/SettingsPage';

export const routes: RouteObject[] = [
  { path: '/login', element: <LoginPage /> },
  {
    element: (
      <RequireAuth>
        <Layout />
      </RequireAuth>
    ),
    children: [
      { index: true, element: <Navigate to="/overview" replace /> },
      { path: 'overview', element: <OverviewPage /> },
      { path: 'projects', element: <ProjectsPage /> },
      { path: 'projects/:projectId/:tab?', element: <ProjectPage /> },
      { path: 'tasks/:taskId', element: <TaskPage /> },
      { path: 'pull-requests/:pullRequestId', element: <PullRequestPage /> },
      { path: 'qa-reports/:qaReportId', element: <QaReportPage /> },
      { path: 'test-runs/:testRunId', element: <TestRunPage /> },
      { path: 'approvals', element: <ApprovalsPage /> },
      { path: 'approvals/:approvalId', element: <ApprovalPage /> },
      { path: 'runs/:runId', element: <RunPage /> },
      { path: 'agents', element: <AgentsPage /> },
      { path: 'agents/:key', element: <AgentPage /> },
      { path: 'costs', element: <CostsPage /> },
      { path: 'metrics', element: <QualityMetricsPage /> },
      { path: 'dead-letters', element: <DeadLettersPage /> },
      { path: 'settings', element: <SettingsPage /> },
    ],
  },
  { path: '*', element: <NotFound /> },
];
