import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { api, unwrap } from '../../api/client';
import type { TimelineItem } from '../../api/types';
import { actorLabel } from '../../components/actor';
import { AgentText } from '../../components/AgentText';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';

const LABEL: Record<TimelineItem['kind'], string> = {
  transition: 'Transition', run: 'Run', handoff: 'Handoff', escalation: 'Escalation', pull_request: 'Pull request', commit: 'Commit',
  review: 'Review', qa_report: 'QA', approval_requested: 'Approval requested', approval_decided: 'Approval decided',
};
const AGENT_WRITTEN = new Set<TimelineItem['kind']>(['handoff', 'escalation', 'review']);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** Where an entry leads: the run, pull request, QA report or approval it records. */
function target(i: TimelineItem): string | null {
  const d = i.details;
  switch (i.kind) {
    case 'run':
      return str(d.runId) && `/runs/${str(d.runId)}`;
    case 'pull_request':
    case 'commit':
    case 'review':
      return str(d.pullRequestId) && `/pull-requests/${str(d.pullRequestId)}`;
    case 'qa_report':
      return str(d.qaReportId) && `/qa-reports/${str(d.qaReportId)}`;
    case 'approval_requested':
    case 'approval_decided':
      return str(d.approvalId) && `/approvals/${str(d.approvalId)}`;
    default:
      return null;
  }
}

function Entry({ item }: { item: TimelineItem }) {
  const to = target(item);
  const summary = AGENT_WRITTEN.has(item.kind) ? <AgentText text={item.summary} /> : <span>{item.summary}</span>;
  const options = item.kind === 'escalation' && Array.isArray(item.details.options) ? item.details.options.filter((o): o is string => typeof o === 'string') : [];
  return (
    <li className={`timeline-${item.kind}`}>
      <span className="muted">{formatDateTime(item.at)}</span> <strong>{LABEL[item.kind]}</strong>
      {item.actor ? <span className="muted"> · {actorLabel(item.actor)}</span> : null}
      <div>{to ? <Link to={to}>{summary}</Link> : summary}</div>
      {item.kind === 'handoff' && str(item.details.toRole) ? <div className="muted">to {str(item.details.toRole)}</div> : null}
      {options.length ? (
        <ul aria-label="Options">
          {options.map((o) => (
            <li key={o}>
              <AgentText text={o} />
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export function Timeline({ taskId }: { taskId: string }) {
  const timeline = useQuery({
    queryKey: ['task', taskId, 'timeline'],
    queryFn: () => unwrap(api.GET('/api/v1/tasks/{id}/timeline', { params: { path: { id: taskId } } })),
    refetchInterval: 5000,
  });
  const items = timeline.data?.items ?? [];
  return (
    <section aria-labelledby="timeline-heading">
      <h2 id="timeline-heading">Timeline</h2>
      <ErrorAlert error={timeline.error} />
      <ol aria-label="Timeline" className="timeline">
        {items.map((i) => (
          <Entry key={i.id} item={i} />
        ))}
      </ol>
      {timeline.isSuccess && items.length === 0 ? <p className="muted">Nothing yet.</p> : null}
    </section>
  );
}
