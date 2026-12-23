import { useQuery } from '@tanstack/react-query';
import { memo, useState } from 'react';
import { api, unwrap } from '../../api/client';
import { AgentText } from '../../components/AgentText';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatInt } from '../../components/format';
import type { RunStreamEvent } from './useRunStream';

const MAX_TEXT = 4000;

/** One line of agent-written content, always as text (React escapes it): never as HTML. */
function describe(e: RunStreamEvent): string {
  const p = e.payload;
  if (e.type === 'message' && typeof p.text === 'string') return `${typeof p.role === 'string' ? p.role : 'message'}: ${p.text}`;
  const json = JSON.stringify(p);
  return json === '{}' ? '' : json;
}

/** Doc 09 `/runs/{id}/tool-calls/{toolCallId}`: the call's outcome and its redacted output preview, as text. */
function ToolCallDetails({ runId, toolCallId, tool }: { runId: string; toolCallId: string; tool: string }) {
  const call = useQuery({
    queryKey: ['tool-call', runId, toolCallId],
    queryFn: () => unwrap(api.GET('/api/v1/runs/{id}/tool-calls/{toolCallId}', { params: { path: { id: runId, toolCallId } } })),
  });
  const c = call.data;
  return (
    <section aria-label={`Tool call ${tool}`} className="tool-call">
      <ErrorAlert error={call.error} />
      {c ? (
        <dl className="facts">
          <dt>Input digest</dt>
          <dd>
            <code>{c.inputDigest}</code>
          </dd>
          <dt>Outcome</dt>
          <dd>{c.finishedAt === null ? 'Still running' : c.ok ? 'OK' : `Failed${c.errorCode ? ` (${c.errorCode})` : ''}`}</dd>
          {c.durationMs !== null ? (
            <>
              <dt>Duration</dt>
              <dd>{formatInt(c.durationMs)} ms</dd>
            </>
          ) : null}
          {c.outputPreview !== null ? (
            <>
              <dt>Output preview (redacted)</dt>
              <dd>
                <pre className="agent-text">
                  <AgentText text={c.outputPreview} />
                </pre>
              </dd>
            </>
          ) : null}
        </dl>
      ) : null}
    </section>
  );
}

/** One event line; memoised so a new batch renders only its own rows. */
const EventRow = memo(function EventRow({ e, runId }: { e: RunStreamEvent; runId: string }) {
  const [open, setOpen] = useState(false);
  const text = describe(e);
  const p = e.payload;
  const call = e.type === 'tool_call_started' && typeof p.toolCallId === 'string' ? { id: p.toolCallId, tool: typeof p.tool === 'string' ? p.tool : 'tool' } : null;
  return (
    <li>
      <span className="muted">
        #{e.seq} step {e.step}
      </span>{' '}
      <strong>{e.type}</strong> <span className="event-text">{text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text}</span>
      {call ? (
        <>
          {' '}
          <button type="button" className="link" aria-expanded={open} aria-label={`Details of ${call.tool}`} onClick={() => setOpen((o) => !o)}>
            {open ? 'Hide' : 'Details'}
          </button>
          {open ? <ToolCallDetails runId={runId} toolCallId={call.id} tool={call.tool} /> : null}
        </>
      ) : null}
    </li>
  );
});

export function RunEvents({ runId, events, hidden }: { runId: string; events: RunStreamEvent[]; hidden: number }) {
  return (
    <section aria-labelledby="events">
      <h2 id="events">Events</h2>
      {hidden ? <p className="muted">{formatInt(hidden)} older events hidden.</p> : null}
      <ol className="events" aria-label="Run events">
        {events.map((e) => (
          <EventRow key={e.seq} e={e} runId={runId} />
        ))}
      </ol>
      {events.length === 0 ? <p className="muted">No events yet.</p> : null}
    </section>
  );
}
