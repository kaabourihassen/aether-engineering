import { act, renderHook, screen, waitFor, within } from '@testing-library/react';
import { useRunStream } from '../src/features/runs/useRunStream';
import { http, HttpResponse } from 'msw';
import type { RunDetail } from '../src/api/types';
import { FakeEventSource } from './eventSource';
import { flushFrames } from './frames';
import { AT, P1, project, R1, run, runDetail } from './fixtures';
import { url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

const ev = (seq: number, payload: Record<string, unknown> = { role: 'assistant', text: `message ${seq}` }, type = 'message') => ({
  seq, step: seq, type, payload, occurredAt: AT,
});
const status = (s: string) => ({ status: s, directive: 'continue', inputTokens: 12345, outputTokens: 678, costUsd: 0.0123, durationMs: 65000, llmCalls: 1 });

function serveRun(detail: () => RunDetail = () => runDetail()) {
  server.use(http.get(url(`/api/v1/runs/${R1}`), () => HttpResponse.json(detail())));
}
/** Opens the run page and waits for its stream to connect. */
async function openRun() {
  const r = renderApp(`/runs/${R1}`);
  await screen.findByRole('heading', { name: /product-manager/ });
  const es = FakeEventSource.latest();
  act(() => es.open());
  return { ...r, es };
}
const eventItems = () => within(screen.getByRole('list', { name: 'Run events' })).queryAllByRole('listitem');

describe('runs (Task 8)', () => {
  it('lists the project runs', async () => {
    server.use(
      http.get(url(`/api/v1/projects/${P1}`), () => HttpResponse.json(project())),
      http.get(url('/api/v1/runs'), ({ request }) => {
        expect(new URL(request.url).searchParams.get('projectId')).toBe(P1);
        return HttpResponse.json({ items: [run({ status: 'SUCCEEDED' })] });
      }),
    );
    renderApp(`/projects/${P1}/runs`);
    const table = await screen.findByRole('table', { name: 'Runs' });
    expect(await within(table).findByRole('link', { name: 'product-manager' })).toHaveAttribute('href', `/runs/${R1}`);
    expect(table).toHaveTextContent('Succeeded');
    expect(table).toHaveTextContent('$0.0123');
  });

  it('shows model, prompt version, tokens, cost and duration', async () => {
    serveRun();
    await openRun();
    const usage = screen.getByRole('region', { name: 'Usage' });
    expect(usage).toHaveTextContent('claude-opus-5-5');
    expect(usage).toHaveTextContent('1.0.0 · ab12cd34ef56');
    expect(usage).toHaveTextContent('12,345');
    expect(usage).toHaveTextContent('$0.0123');
    expect(usage).toHaveTextContent(/estimate/i);
    expect(usage).toHaveTextContent('1m 05s');
    expect(within(usage).getByRole('table', { name: 'LLM calls' })).toHaveTextContent('end_turn');
  });

  it('streams events live and stops when the run ends', async () => {
    serveRun();
    const { es } = await openRun();
    expect(es.url).toBe(`/api/v1/stream/runs/${R1}`);
    act(() => {
      es.emit('run.status', status('RUNNING'));
      es.emit('run.event', ev(1), 1);
      es.emit('run.event', ev(2), 2);
      flushFrames();
    });
    expect(eventItems()).toHaveLength(2);
    act(() => {
      es.emit('run.status', status('SUCCEEDED'));
      es.emit('run.end', {});
    });
    expect(await screen.findByText('Succeeded')).toBeInTheDocument();
    expect(es.close).toHaveBeenCalled();
  });

  it('drops duplicate events after a reconnect', async () => {
    serveRun();
    const { es } = await openRun();
    act(() => {
      es.emit('run.event', ev(1), 1);
      es.emit('run.event', ev(2), 2);
      es.drop();
      es.open();
      es.emit('run.event', ev(2), 2);
      es.emit('run.event', ev(3), 3);
      flushFrames();
    });
    expect(eventItems().map((li) => li.textContent)).toEqual([expect.stringContaining('message 1'), expect.stringContaining('message 2'), expect.stringContaining('message 3')]);
  });

  it('caps the event list', async () => {
    serveRun();
    const { es } = await openRun();
    act(() => {
      for (let i = 1; i <= 1500; i++) es.emit('run.event', ev(i), i);
      flushFrames();
    });
    expect(eventItems()).toHaveLength(1000);
    expect(screen.getByText('500 older events hidden.')).toBeInTheDocument();
    expect(eventItems()[0]).toHaveTextContent('message 501');
  });

  it('renders an assistant message as text', async () => {
    serveRun();
    const { es, container } = await openRun();
    act(() => {
      es.emit('run.event', ev(1, { role: 'assistant', text: '<img src=x onerror=alert(1)>' }), 1);
      flushFrames();
    });
    expect(eventItems()[0]).toHaveTextContent('<img src=x onerror=alert(1)>');
    expect(container.querySelector('img')).toBeNull();
  });

  it('reopens the stream from the last event when the browser gives up (502 behind nginx)', async () => {
    serveRun();
    const { es } = await openRun();
    act(() => {
      es.emit('run.event', ev(1), 1);
      es.emit('run.event', ev(2), 2);
      flushFrames();
      es.fail();
    });
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2), { timeout: 4000 });
    const again = FakeEventSource.latest();
    expect(again.url).toBe(`/api/v1/stream/runs/${R1}?after=2`);
    act(() => {
      again.open();
      again.emit('run.event', ev(2), 2);
      again.emit('run.event', ev(3), 3);
      flushFrames();
    });
    expect(eventItems().map((li) => li.textContent)).toEqual([expect.stringContaining('message 1'), expect.stringContaining('message 2'), expect.stringContaining('message 3')]);
  });

  it('renders streamed events once per frame, not once per event', () => {
    let renders = 0;
    const { result } = renderHook(() => {
      renders++;
      return useRunStream(R1);
    });
    const es = FakeEventSource.latest();
    act(() => es.open());
    const before = renders;
    // Each SSE message is its own browser task: one act per event.
    for (let i = 1; i <= 300; i++) act(() => es.emit('run.event', ev(i), i));
    expect(renders - before).toBeLessThan(5);
    act(() => flushFrames());
    expect(result.current.events).toHaveLength(300);
  });

  it('cancels a running run after confirmation', async () => {
    let cancelled = 0;
    serveRun(() => runDetail({ status: cancelled ? 'CANCELLED' : 'RUNNING' }));
    server.use(
      http.post(url(`/api/v1/runs/${R1}/cancel`), () => {
        cancelled++;
        return HttpResponse.json(run({ status: 'CANCELLED' }));
      }),
    );
    const { user } = await openRun();
    await user.click(screen.getByRole('button', { name: 'Cancel run' }));
    expect(cancelled).toBe(0);
    await user.click(screen.getByRole('button', { name: 'Confirm cancel' }));
    expect(await screen.findByText('Cancelled')).toBeInTheDocument();
    expect(cancelled).toBe(1);
  });
});
