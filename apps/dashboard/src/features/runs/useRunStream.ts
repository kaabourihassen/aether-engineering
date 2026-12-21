import { useEffect, useEffectEvent, useState } from 'react';
import type { Run } from '../../api/types';

/** `run.event` data (IN-40). */
export interface RunStreamEvent {
  seq: number;
  step: number;
  type: string;
  payload: Record<string, unknown>;
  occurredAt: string;
}
/** `run.status` data (IN-40). */
export interface RunStatusEvent {
  status: Run['status'];
  directive: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number | null;
  llmCalls: number;
}

export const MAX_EVENTS = 1000;

interface State {
  runId: string;
  events: RunStreamEvent[];
  hidden: number;
  status: RunStatusEvent | null;
  connected: boolean;
  ended: boolean;
}
const initial = (runId: string): State => ({ runId, events: [], hidden: 0, status: null, connected: false, ended: false });

const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;

/**
 * A run's live stream. A dropped connection is retried by the browser with Last-Event-ID; when the browser gives
 * up for good (a 502 from nginx while the control plane restarts closes an EventSource permanently), the hook
 * opens a new one with `?after=<last seq>`, backing off from 1 s to 30 s. Any replay overlap is dropped by `seq`
 * (monotonic per run). Events are buffered and rendered once per animation frame, and only the newest MAX_EVENTS
 * are kept, so a run with thousands of events stays responsive. Closed on `run.end`.
 */
export function useRunStream(runId: string, onStatus?: (s: RunStatusEvent) => void) {
  const [stored, setState] = useState<State>(() => initial(runId));
  // State belongs to one run: navigating to another run starts from empty without a reset inside the effect.
  const state = stored.runId === runId ? stored : initial(runId);
  const statusChanged = useEffectEvent((s: RunStatusEvent) => onStatus?.(s));

  useEffect(() => {
    let lastSeq = 0;
    let es: EventSource | null = null;
    let disposed = false;
    let retryMs = RETRY_MIN_MS;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let pending: RunStreamEvent[] = [];
    let pendingDropped = 0; // events trimmed from the buffer before they were ever rendered
    let frame: number | null = null;
    const patch = (f: (s: State) => State) => setState((s) => f(s.runId === runId ? s : initial(runId)));

    const flush = () => {
      frame = null;
      if (!pending.length) return;
      const batch = pending;
      const dropped = pendingDropped;
      pending = [];
      pendingDropped = 0;
      patch((s) => {
        const events = s.events.concat(batch);
        const over = events.length - MAX_EVENTS;
        return over > 0 ? { ...s, events: events.slice(over), hidden: s.hidden + dropped + over } : { ...s, events, hidden: s.hidden + dropped };
      });
    };
    const parse = <T,>(e: Event): T | null => {
      try {
        return JSON.parse((e as MessageEvent<string>).data) as T;
      } catch {
        return null;
      }
    };

    const connect = () => {
      const source = new EventSource(`/api/v1/stream/runs/${runId}${lastSeq ? `?after=${lastSeq}` : ''}`);
      es = source;
      source.onopen = () => {
        retryMs = RETRY_MIN_MS;
        patch((s) => ({ ...s, connected: true }));
      };
      source.onerror = () => {
        patch((s) => ({ ...s, connected: false }));
        // CONNECTING: the browser retries by itself. CLOSED: it gave up, so reconnect from the last event.
        if (source.readyState !== EventSource.CLOSED || disposed) return;
        retryTimer = setTimeout(connect, retryMs);
        retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
      };
      source.addEventListener('run.event', (e) => {
        const ev = parse<RunStreamEvent>(e);
        if (!ev || ev.seq <= lastSeq) return;
        lastSeq = ev.seq;
        pending.push(ev);
        if (pending.length > MAX_EVENTS) {
          pendingDropped += pending.length - MAX_EVENTS;
          pending = pending.slice(-MAX_EVENTS);
        }
        frame ??= requestAnimationFrame(flush);
      });
      source.addEventListener('run.status', (e) => {
        const s = parse<RunStatusEvent>(e);
        if (!s) return;
        patch((st) => ({ ...st, status: s }));
        statusChanged(s);
      });
      source.addEventListener('run.end', () => {
        disposed = true;
        source.close();
        if (frame !== null) cancelAnimationFrame(frame);
        flush();
        patch((s) => ({ ...s, connected: false, ended: true }));
      });
    };
    connect();

    return () => {
      disposed = true;
      clearTimeout(retryTimer);
      if (frame !== null) cancelAnimationFrame(frame);
      es?.close();
    };
  }, [runId]);

  return { events: state.events, hidden: state.hidden, status: state.status, connected: state.connected, ended: state.ended };
}
