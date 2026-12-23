import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { api, unwrap } from '../../api/client';
import type { ReviewWithFindings } from '../../api/types';
import { AgentText, shortSha } from '../../components/AgentText';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { humanize, StatusBadge } from '../../components/StatusBadge';
import { EvidenceChain } from './EvidenceChain';

export function PullRequestPage() {
  const { pullRequestId = '' } = useParams();
  const path = { params: { path: { id: pullRequestId } } };
  const pr = useQuery({ queryKey: ['pull-request', pullRequestId], queryFn: () => unwrap(api.GET('/api/v1/pull-requests/{id}', path)), refetchInterval: 10_000 });
  const reviews = useQuery({ queryKey: ['pull-request', pullRequestId, 'reviews'], queryFn: () => unwrap(api.GET('/api/v1/pull-requests/{id}/reviews', path)) });
  const p = pr.data;
  return (
    <>
      <ErrorAlert error={pr.error ?? reviews.error} />
      {p ? (
        <>
          <h1>
            <span className="muted">PR #{p.number}</span> {p.title}
          </h1>
          <dl className="facts">
            <dt>State</dt>
            <dd>
              <StatusBadge status={p.state} />
              {p.draft ? <span className="muted"> draft</span> : null}
            </dd>
            <dt>Task</dt>
            <dd>
              <Link to={`/tasks/${p.task.id}`}>
                {p.task.key} {p.task.title}
              </Link>{' '}
              <StatusBadge status={p.task.status} />
            </dd>
            <dt>Branch</dt>
            <dd>
              <code>{p.headBranch}</code> → <code>{p.baseBranch}</code>
            </dd>
            <dt>Head</dt>
            <dd>
              <code>{shortSha(p.headSha)}</code>
            </dd>
            <dt>Opened</dt>
            <dd>{formatDateTime(p.createdAt)}</dd>
            {p.mergedAt ? (
              <>
                <dt>Merged</dt>
                <dd>
                  {formatDateTime(p.mergedAt)} by {p.mergedByLogin ?? '—'}
                </dd>
              </>
            ) : null}
            {p.securityReasons.length ? (
              <>
                <dt>Security-sensitive</dt>
                <dd>{p.securityReasons.join(', ')}</dd>
              </>
            ) : null}
            {p.url.startsWith('https://') ? (
              <>
                <dt>On GitHub</dt>
                <dd>
                  <a href={p.url} rel="noreferrer noopener" target="_blank">
                    GitHub
                  </a>
                </dd>
              </>
            ) : null}
          </dl>
          <h2>Evidence at the head</h2>
          <EvidenceChain pr={p} />
          <h2>Reviews</h2>
          {(reviews.data?.items ?? []).map((r) => (
            <ReviewCard key={r.id} review={r} />
          ))}
          {reviews.isSuccess && reviews.data.items.length === 0 ? <p className="muted">No reviews yet.</p> : null}
          <Diff pullRequestId={pullRequestId} />
        </>
      ) : null}
    </>
  );
}

function ReviewCard({ review: r }: { review: ReviewWithFindings }) {
  const rows = [
    ...r.securityFindings.map((f) => ({ id: f.id, severity: f.severity, title: f.title, file: f.file, line: f.line, blocking: (f.severity === 'CRITICAL' || f.severity === 'HIGH') && f.status === 'open', status: f.status })),
    ...r.findings.map((f) => ({ id: f.id, severity: f.severity, title: f.title, file: f.file, line: f.line, blocking: f.blocking, status: f.status })),
  ];
  return (
    <section className="card review" aria-labelledby={`review-${r.id}`}>
      <h3 id={`review-${r.id}`}>
        {r.kind === 'code' ? 'Code' : 'Security'} review — {humanize(r.outcome)}
      </h3>
      <p className="muted">
        at <code>{shortSha(r.headSha)}</code> · {formatDateTime(r.createdAt)}
        {r.stale ? ' · stale' : ''}
      </p>
      <p>
        <AgentText text={r.summary} />
      </p>
      {rows.length ? (
        <table aria-label={`Findings of review ${shortSha(r.headSha)} ${r.kind}`}>
          <thead>
            <tr>
              <th>Severity</th>
              <th>Finding</th>
              <th>Where</th>
              <th>Blocking</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((f) => (
              <tr key={f.id}>
                <td>
                  <StatusBadge status={f.severity} label={f.severity} />
                </td>
                <td>
                  <AgentText text={f.title} />
                </td>
                <td>{f.file ? <code>{f.line ? `${f.file}:${f.line}` : f.file}</code> : '—'}</td>
                <td>{f.blocking ? 'Yes' : 'No'}</td>
                <td>{humanize(f.status)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="muted">No findings.</p>
      )}
    </section>
  );
}

function Diff({ pullRequestId }: { pullRequestId: string }) {
  const [shown, setShown] = useState(false);
  const diff = useQuery({
    queryKey: ['pull-request', pullRequestId, 'diff'],
    queryFn: () => unwrap(api.GET('/api/v1/pull-requests/{id}/diff', { params: { path: { id: pullRequestId } } })),
    enabled: shown,
  });
  return (
    <section aria-labelledby="pr-diff">
      <h2 id="pr-diff">Diff</h2>
      <button type="button" onClick={() => setShown((s) => !s)} aria-expanded={shown}>
        {shown ? 'Hide diff' : 'Show diff'}
      </button>
      <ErrorAlert error={diff.error} />
      {shown && diff.data ? (
        <>
          {diff.data.truncated ? <p className="muted">The diff is truncated (over 2 MiB).</p> : null}
          <pre className="diff">{diff.data.diff}</pre>
        </>
      ) : null}
    </section>
  );
}
