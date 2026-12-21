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

/**
 * A run's live stream. The browser reconnects a dropped EventSource and sends Last-Event-ID, so the server
 * resumes after the last event; any replay overlap is dropped by `seq` (monotonic per run). Only the newest
 * MAX_EVENTS stay in memory, so a run with thousands of events stays responsive. Closed on `run.end`.
 */
export function useRunStream(runId: string, onStatus?: (s: RunStatusEvent) => void) {
  const [stored, setState] = useState<State>(() => initial(runId));
  // State belongs to one run: navigating to another run starts from empty without a reset inside the effect.
  const state = stored.runId === runId ? stored : initial(runId);
  const statusChanged = useEffectEvent((s: RunStatusEvent) => onStatus?.(s));

  useEffect(() => {
    let lastSeq = 0;
    const patch = (f: (s: State) => State) => setState((s) => f(s.runId === runId ? s : initial(runId)));
    const es = new EventSource(`/api/v1/stream/runs/${runId}`);
    es.onopen = () => patch((s) => ({ ...s, connected: true }));
    es.onerror = () => patch((s) => ({ ...s, connected: false }));
    const parse = <T,>(e: Event): T | null => {
      try {
        return JSON.parse((e as MessageEvent<string>).data) as T;
      } catch {
        return null;
      }
    };
    es.addEventListener('run.event', (e) => {
      const ev = parse<RunStreamEvent>(e);
      if (!ev || ev.seq <= lastSeq) return;
      lastSeq = ev.seq;
      patch((s) => {
        const events = [...s.events, ev];
        const over = events.length - MAX_EVENTS;
        return over > 0 ? { ...s, events: events.slice(over), hidden: s.hidden + over } : { ...s, events };
      });
    });
    es.addEventListener('run.status', (e) => {
      const s = parse<RunStatusEvent>(e);
      if (!s) return;
      patch((st) => ({ ...st, status: s }));
      statusChanged(s);
    });
    es.addEventListener('run.end', () => {
      es.close();
      patch((s) => ({ ...s, connected: false, ended: true }));
    });
    return () => es.close();
  }, [runId]);

  return { events: state.events, hidden: state.hidden, status: state.status, connected: state.connected, ended: state.ended };
}
