import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { screen, waitFor } from '@testing-library/react';
import { http, HttpResponse, type JsonBodyType } from 'msw';
import { SCREENS } from '../src/app/inventory';
import { seriousAxe } from './axe';
import { FakeEventSource } from './eventSource';
import {
  agentDetail, agentMetrics, agentSummary, approval, boardItem, communication, costMetrics, deadLetter, modelPrice, overview, P1, planApproval, planSummary,
  project, PR1, pullRequest, qualityMetrics, pullRequestDetail, pullRequestListItem, QA1, qaReportDetail, qaReportSummary, R1, repository, requirementDoc, review, run,
  runDetail, securityFinding, settings, T1, taskDetail, testRunDetail, timelineItem, TR1, A1,
} from './fixtures';
import { loggedIn, url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

const PARAMS: Record<string, string> = { projectId: P1, key: 'code-reviewer', taskId: T1, runId: R1, pullRequestId: PR1, qaReportId: QA1, testRunId: TR1, approvalId: A1 };

/** One response for every API read a screen makes (doc 09 paths); `{param}` matches one segment. */
const RESPONSES: [string, () => JsonBodyType][] = [
  ['/api/v1/overview', () => overview()],
  ['/api/v1/projects', () => ({ items: [project()] })],
  ['/api/v1/projects/{id}', () => project()],
  ['/api/v1/projects/{id}/requirements', () => ({ items: [requirementDoc()] })],
  ['/api/v1/projects/{id}/plans', () => ({ items: [planSummary()] })],
  ['/api/v1/projects/{id}/repositories', () => ({ items: [repository()] })],
  ['/api/v1/projects/{id}/tasks', () => ({ items: [boardItem({ id: T1 }), boardItem({ status: 'IN_PROGRESS' })] })],
  ['/api/v1/projects/{id}/pull-requests', () => ({ items: [pullRequestListItem()] })],
  ['/api/v1/projects/{id}/security-findings', () => ({ items: [securityFinding()] })],
  ['/api/v1/projects/{id}/communications', () => ({ items: [communication()] })],
  ['/api/v1/runs', () => ({ items: [run()] })],
  ['/api/v1/runs/{id}', () => runDetail()],
  ['/api/v1/agents', () => ({ items: [agentSummary()] })],
  ['/api/v1/agents/{key}', () => agentDetail()],
  ['/api/v1/agents/{key}/runs', () => ({ items: [run()] })],
  ['/api/v1/tasks/{id}', () => taskDetail(boardItem({ id: T1 }))],
  ['/api/v1/tasks/{id}/timeline', () => ({ items: [timelineItem()] })],
  ['/api/v1/tasks/{id}/pull-request', () => pullRequest()],
  ['/api/v1/tasks/{id}/qa-reports', () => ({ items: [qaReportSummary()] })],
  ['/api/v1/pull-requests/{id}', () => pullRequestDetail()],
  ['/api/v1/pull-requests/{id}/reviews', () => ({ items: [review()] })],
  ['/api/v1/pull-requests/{id}/diff', () => ({ diff: 'diff --git a/x b/x\n+x\n', truncated: false })],
  ['/api/v1/qa-reports/{id}', () => qaReportDetail()],
  ['/api/v1/test-runs/{id}', () => testRunDetail()],
  ['/api/v1/approvals', () => ({ items: [approval()] })],
  ['/api/v1/approvals/{id}', () => planApproval()],
  ['/api/v1/metrics/costs', () => costMetrics()],
  ['/api/v1/metrics/agents', () => agentMetrics()],
  ['/api/v1/metrics/quality', () => qualityMetrics()],
  ['/api/v1/settings', () => settings()],
  ['/api/v1/settings/model-prices', () => ({ items: [modelPrice()] })],
  ['/api/v1/dead-letters', () => ({ items: [deadLetter()] })],
];
const matcher = (pattern: string) => new RegExp(`^${pattern.replace(/\{[^}]+\}/g, '[^/]+')}$`);

/** The doc 09 patterns requested so far. */
let requested: Set<string>;
beforeEach(() => {
  requested = new Set();
  server.use(
    loggedIn,
    http.get(url('/api/v1/*'), ({ request }) => {
      const path = new URL(request.url).pathname;
      const hit = RESPONSES.find(([p]) => matcher(p).test(path));
      if (!hit) return HttpResponse.json({ title: `no inventory response for ${path}`, status: 500 }, { status: 500 });
      requested.add(hit[0]);
      return HttpResponse.json(hit[1]());
    }),
  );
});

const fill = (path: string) => path.replace(/:([a-zA-Z]+)/g, (_m, p: string) => PARAMS[p]!);

describe('brief §12 screen inventory (M6 AC 1, AC 6)', () => {
  it.each(SCREENS.map((s) => [s.screen, s] as const))('%s renders from its API reads, with no serious or critical axe violations', async (_name, s) => {
    const { container } = renderApp(fill(s.path));
    await screen.findAllByRole('heading', { level: 1 }); // rendered Markdown may carry its own h1
    await waitFor(() => {
      for (const api of s.api) {
        if (api.startsWith('/api/v1/stream/')) expect(FakeEventSource.instances.some((e) => matcher(api).test(new URL(e.url, location.origin).pathname))).toBe(true);
        else expect([...requested], api).toContain(api);
      }
    });
    expect(screen.queryByRole('alert')).toBeNull(); // no failed read
    expect(await seriousAxe(container)).toEqual([]);
  });

  it('every inventory API path is in the OpenAPI document', () => {
    const openapi = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'control-plane', 'openapi.json'), 'utf8')) as { paths: Record<string, unknown> };
    for (const s of SCREENS) for (const api of s.api) expect(Object.keys(openapi.paths), `${s.screen}: ${api}`).toContain(api);
  });

  it('every routed page is in the inventory', () => {
    const routes = readFileSync(join(import.meta.dirname, '..', 'src', 'app', 'routes.tsx'), 'utf8');
    const paths = [...routes.matchAll(/path: '([^']+)'/g)].map((m) => m[1]!).filter((p) => !['/login', '*', 'projects/:projectId/:tab?'].includes(p));
    const listed = SCREENS.map((s) => s.path.slice(1));
    for (const p of paths) expect(listed, p).toContain(p);
  });
});

describe('seriousAxe', () => {
  it('reports a critical violation (an image without alt text)', async () => {
    const div = document.createElement('div');
    div.innerHTML = '<img src="/x.png">';
    document.body.append(div);
    expect(await seriousAxe(div)).toEqual([expect.stringMatching(/^image-alt:/)]);
    div.remove();
  });
});
