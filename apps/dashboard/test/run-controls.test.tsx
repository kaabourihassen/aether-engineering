import { act, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { RunDetail } from '../src/api/types';
import { axeViolations } from './axe';
import { FakeEventSource } from './eventSource';
import { flushFrames } from './frames';
import { AT, P1, project, R1, run, runDetail, testRunDetail, TR1 } from './fixtures';
import { problem, url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

const TC1 = '00000000-0000-4000-8000-000000000c01';
const HOSTILE = '<img src=x onerror=alert(1)>';

function serveRun(detail: () => RunDetail) {
  server.use(http.get(url(`/api/v1/runs/${R1}`), () => HttpResponse.json(detail())));
}
async function openRun() {
  const r = renderApp(`/runs/${R1}`);
  await screen.findByRole('heading', { name: /product-manager/ });
  const es = FakeEventSource.latest();
  act(() => es.open());
  return { ...r, es };
}

describe('run controls (M6 AC 3)', () => {
  it('pauses a running run, shows the request until the agent honours it, then offers resume', async () => {
    let current = runDetail({ status: 'RUNNING' });
    serveRun(() => current);
    server.use(
      http.post(url(`/api/v1/runs/${R1}/pause`), () => {
        current = runDetail({ status: 'RUNNING', directive: 'pause' });
        return HttpResponse.json(run({ status: 'RUNNING', directive: 'pause' }));
      }),
      http.post(url(`/api/v1/runs/${R1}/resume`), () => {
        current = runDetail({ status: 'QUEUED', directive: 'continue' });
        return HttpResponse.json(run({ status: 'QUEUED' }));
      }),
    );
    const { user } = await openRun();
    await user.click(screen.getByRole('button', { name: 'Pause run' }));
    expect(await screen.findByText('Pause requested: the agent stops at its next heartbeat.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pause run' })).not.toBeInTheDocument();

    current = runDetail({ status: 'PAUSED', directive: 'pause' });
    act(() => FakeEventSource.latest().emit('run.status', { status: 'PAUSED', directive: 'pause', inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0, llmCalls: 0 }));
    await user.click(await screen.findByRole('button', { name: 'Resume run' }));
    // The server's stream reports the re-queued run at its next poll.
    act(() => FakeEventSource.latest().emit('run.status', { status: 'QUEUED', directive: 'continue', inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0, llmCalls: 0 }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Resume run' })).not.toBeInTheDocument());
    expect(screen.queryByText(/Pause requested/)).not.toBeInTheDocument();
  });

  it("shows the server's reason when a resume is refused", async () => {
    serveRun(() => runDetail({ status: 'PAUSED', directive: 'pause' }));
    server.use(
      http.post(url(`/api/v1/runs/${R1}/resume`), () => problem(409, 'PROJECT_PAUSED', 'Conflict', 'The run belongs to a paused project: resume the project instead')),
    );
    const { user } = await openRun();
    await user.click(screen.getByRole('button', { name: 'Resume run' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('resume the project instead');
  });

  it('shows a tool call’s details as text', async () => {
    serveRun(() => runDetail({ status: 'RUNNING' }));
    server.use(
      http.get(url(`/api/v1/runs/${R1}/tool-calls/${TC1}`), () =>
        HttpResponse.json({
          toolCallId: TC1, tool: 'fs.read', step: 2, startedAt: AT, inputDigest: 'sha256:abc', finishedAt: AT, ok: false, errorCode: 'NOT_FOUND', durationMs: 1500, outputPreview: HOSTILE,
        }),
      ),
    );
    const { user, container } = await openRun();
    act(() => {
      FakeEventSource.latest().emit('run.event', { seq: 1, step: 2, type: 'tool_call_started', payload: { toolCallId: TC1, tool: 'fs.read', inputDigest: 'sha256:abc' }, occurredAt: AT }, 1);
      flushFrames();
    });
    await user.click(await screen.findByRole('button', { name: 'Details of fs.read' }));
    const details = await screen.findByRole('region', { name: 'Tool call fs.read' });
    expect(details).toHaveTextContent('NOT_FOUND');
    expect(details).toHaveTextContent('1,500 ms');
    expect(details).toHaveTextContent(HOSTILE);
    expect(container.querySelector('img')).toBeNull();
    expect(await axeViolations(container)).toEqual([]);
  });
});

describe('project controls (M6 AC 3)', () => {
  it('pauses and resumes a project', async () => {
    let current = project({ status: 'active' });
    server.use(
      http.get(url(`/api/v1/projects/${P1}`), () => HttpResponse.json(current)),
      http.get(url(`/api/v1/projects/${P1}/requirements`), () => HttpResponse.json({ items: [] })),
      http.post(url(`/api/v1/projects/${P1}/pause`), () => {
        current = project({ status: 'paused' });
        return HttpResponse.json(current);
      }),
      http.post(url(`/api/v1/projects/${P1}/resume`), () => {
        current = project({ status: 'active' });
        return HttpResponse.json(current);
      }),
    );
    const { user } = renderApp(`/projects/${P1}`);
    await user.click(await screen.findByRole('button', { name: 'Pause project' }));
    await user.click(screen.getByRole('button', { name: 'Confirm pause' }));
    const head = await screen.findByRole('heading', { level: 1 });
    await waitFor(() => expect(within(head.parentElement!).getByText('Paused')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Resume project' }));
    expect(await screen.findByRole('button', { name: 'Pause project' })).toBeInTheDocument();
  });
});

describe('artifact downloads', () => {
  it('links each test-run artifact to its download', async () => {
    const detail = testRunDetail();
    server.use(http.get(url(`/api/v1/test-runs/${TR1}`), () => HttpResponse.json(detail)));
    renderApp(`/test-runs/${TR1}`);
    const link = await screen.findByRole('link', { name: 'Download stdout' });
    expect(link).toHaveAttribute('href', `/api/v1/artifacts/${detail.artifacts[0]!.id}/content`);
    expect(link).toHaveAttribute('download');
  });
});
