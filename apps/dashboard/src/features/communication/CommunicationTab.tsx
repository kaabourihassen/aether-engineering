import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, unwrap } from '../../api/client';
import type { CommunicationItem } from '../../api/types';
import { AgentText } from '../../components/AgentText';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { humanize } from '../../components/StatusBadge';

type Kind = CommunicationItem['kind'];
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function Message({ item: c }: { item: CommunicationItem }) {
  const d = c.details;
  const options = Array.isArray(d.options) ? d.options.filter((o): o is string => typeof o === 'string') : [];
  return (
    <li>
      <article aria-label={`${c.kind === 'handoff' ? 'Handoff' : 'Escalation'} by ${c.agentKey}`} className={`card message message-${c.kind}`}>
        <p className="muted">
          {formatDateTime(c.at)} · <strong>{c.kind === 'handoff' ? 'Handoff' : 'Escalation'}</strong> · <Link to={`/runs/${c.runId}`}>{c.agentKey}</Link>
          {c.taskId && c.taskKey ? (
            <>
              {' '}
              · <Link to={`/tasks/${c.taskId}`}>{c.taskKey}</Link>
            </>
          ) : null}
        </p>
        {c.kind === 'handoff' ? (
          <>
            <p>
              <span className="muted">to {str(d.toRole)}: </span>
              <AgentText text={str(d.summary)} />
            </p>
            <details>
              <summary>Details</summary>
              <AgentText text={str(d.details)} />
            </details>
          </>
        ) : (
          <>
            <p className="muted">
              {humanize(str(d.severity))} · for {str(d.audience)}
            </p>
            <p>
              <AgentText text={str(d.question)} />
            </p>
            {options.length ? (
              <ul aria-label="Options">
                {options.map((o) => (
                  <li key={o}>
                    <AgentText text={o} />
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        )}
      </article>
    </li>
  );
}

/** M6b (IN-117): what the project's agents handed off and escalated, newest first. */
export function CommunicationTab({ projectId }: { projectId: string }) {
  const [kind, setKind] = useState<Kind | ''>('');
  const query = kind ? { kind } : {};
  const messages = useQuery({
    queryKey: ['communications', projectId, query],
    queryFn: () => unwrap(api.GET('/api/v1/projects/{id}/communications', { params: { path: { id: projectId }, query } })),
    refetchInterval: 10_000,
  });
  const items = messages.data?.items ?? [];
  return (
    <>
      <div className="filters">
        <label>
          Kind{' '}
          <select value={kind} onChange={(e) => setKind(e.target.value as Kind | '')}>
            <option value="">All</option>
            <option value="handoff">Handoffs</option>
            <option value="escalation">Escalations</option>
          </select>
        </label>
      </div>
      <ErrorAlert error={messages.error} />
      <ul aria-label="Communication" className="messages">
        {items.map((c) => (
          <Message key={c.id} item={c} />
        ))}
      </ul>
      {messages.isSuccess && items.length === 0 ? <p className="muted">No handoffs or escalations yet.</p> : null}
    </>
  );
}
