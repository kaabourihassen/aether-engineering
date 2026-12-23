/**
 * M6 AC 1 (IN-119): every screen of the brief §12 management UI (doc 15 M6 scope), the route that shows it and the
 * API reads that back it. Tests render each one from those reads and run axe on it (`test/inventory.test.tsx`); the
 * application itself does not import this list.
 */
export interface Screen {
  /** The brief §12 name. */
  screen: string;
  /** A route of `routes.tsx`; `:params` are filled by the test. */
  path: string;
  /** Doc 09 GET paths the screen reads (all in openapi.json). */
  api: string[];
}

export const SCREENS: readonly Screen[] = [
  { screen: 'Org overview', path: '/overview', api: ['/api/v1/overview'] },
  { screen: 'Projects', path: '/projects', api: ['/api/v1/projects'] },
  { screen: 'Project requirements', path: '/projects/:projectId/requirements', api: ['/api/v1/projects/{id}', '/api/v1/projects/{id}/requirements'] },
  { screen: 'Project plans', path: '/projects/:projectId/plans', api: ['/api/v1/projects/{id}/plans'] },
  { screen: 'Repositories', path: '/projects/:projectId/repositories', api: ['/api/v1/projects/{id}/repositories'] },
  { screen: 'Task board', path: '/projects/:projectId/board', api: ['/api/v1/projects/{id}/tasks'] },
  { screen: 'Project runs', path: '/projects/:projectId/runs', api: ['/api/v1/runs'] },
  { screen: 'Project pull requests', path: '/projects/:projectId/pull-requests', api: ['/api/v1/projects/{id}/pull-requests'] },
  { screen: 'Security findings', path: '/projects/:projectId/security', api: ['/api/v1/projects/{id}/security-findings'] },
  { screen: 'Agent communication history', path: '/projects/:projectId/communication', api: ['/api/v1/projects/{id}/communications'] },
  { screen: 'Agents', path: '/agents', api: ['/api/v1/agents'] },
  { screen: 'Agent definition, prompt, versions and eval results', path: '/agents/:key', api: ['/api/v1/agents/{key}', '/api/v1/agents/{key}/runs'] },
  { screen: 'Task detail timeline', path: '/tasks/:taskId', api: ['/api/v1/tasks/{id}', '/api/v1/tasks/{id}/timeline', '/api/v1/tasks/{id}/pull-request', '/api/v1/tasks/{id}/qa-reports'] },
  { screen: 'Live run view and execution logs', path: '/runs/:runId', api: ['/api/v1/runs/{id}', '/api/v1/stream/runs/{id}'] },
  { screen: 'PR view with evidence chain and review findings', path: '/pull-requests/:pullRequestId', api: ['/api/v1/pull-requests/{id}', '/api/v1/pull-requests/{id}/reviews'] },
  { screen: 'QA report', path: '/qa-reports/:qaReportId', api: ['/api/v1/qa-reports/{id}'] },
  { screen: 'Test run logs', path: '/test-runs/:testRunId', api: ['/api/v1/test-runs/{id}'] },
  { screen: 'Approval centre', path: '/approvals', api: ['/api/v1/approvals'] },
  { screen: 'Approval decision', path: '/approvals/:approvalId', api: ['/api/v1/approvals/{id}'] },
  { screen: 'Cost monitoring', path: '/costs', api: ['/api/v1/metrics/costs', '/api/v1/metrics/agents'] },
  { screen: 'Quality metrics', path: '/metrics', api: ['/api/v1/metrics/quality', '/api/v1/metrics/agents', '/api/v1/metrics/costs'] },
  { screen: 'Settings', path: '/settings', api: ['/api/v1/settings', '/api/v1/settings/model-prices'] },
  { screen: 'DLQ management', path: '/dead-letters', api: ['/api/v1/dead-letters'] },
];
