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

export function RunEvents({ events, hidden }: { events: RunStreamEvent[]; hidden: number }) {
  return (
    <section aria-labelledby="events">
      <h2 id="events">Events</h2>
      {hidden ? <p className="muted">{formatInt(hidden)} older events hidden.</p> : null}
      <ol className="events" aria-label="Run events">
        {events.map((e) => {
          const text = describe(e);
          return (
            <li key={e.seq}>
              <span className="muted">
                #{e.seq} step {e.step}
              </span>{' '}
              <strong>{e.type}</strong> <span className="event-text">{text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text}</span>
            </li>
          );
        })}
      </ol>
      {events.length === 0 ? <p className="muted">No events yet.</p> : null}
    </section>
  );
}
