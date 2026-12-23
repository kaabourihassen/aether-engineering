import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { api, unwrap } from '../../api/client';
import { AgentText, shortSha } from '../../components/AgentText';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { humanize, StatusBadge } from '../../components/StatusBadge';

interface Scenario { name: string; status: string; expected: string; actual: string; testRunId: string | null }
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
/** The report is the agent's QAReport@1 output (json): only well-formed scenario objects are shown. */
function scenariosOf(report: Record<string, unknown>): Scenario[] {
  if (!Array.isArray(report.scenarios)) return [];
  return report.scenarios
    .filter((s): s is Record<string, unknown> => typeof s === 'object' && s !== null && !Array.isArray(s))
    .map((s) => ({ name: str(s.name), status: str(s.status), expected: str(s.expected), actual: str(s.actual), testRunId: typeof s.testRunId === 'string' ? s.testRunId : null }));
}
const yesNo = (v: boolean | null) => (v === null ? '—' : v ? 'Yes' : 'No');

export function QaReportPage() {
  const { qaReportId = '' } = useParams();
  const qa = useQuery({ queryKey: ['qa-report', qaReportId], queryFn: () => unwrap(api.GET('/api/v1/qa-reports/{id}', { params: { path: { id: qaReportId } } })) });
  const r = qa.data;
  const scenarios = r ? scenariosOf(r.report) : [];
  return (
    <>
      <ErrorAlert error={qa.error} />
      {r ? (
        <>
          <h1>QA report — {humanize(r.verdict)}</h1>
          <dl className="facts">
            <dt>Task</dt>
            <dd>
              <Link to={`/tasks/${r.taskId}`}>Task</Link>
            </dd>
            <dt>Pull request</dt>
            <dd>
              <Link to={`/pull-requests/${r.pullRequestId}`}>PR</Link> at <code>{shortSha(r.headSha)}</code>
            </dd>
            <dt>All criteria verified</dt>
            <dd>{yesNo(r.allCriteriaVerified)}</dd>
            <dt>Reported</dt>
            <dd>
              {formatDateTime(r.createdAt)}
              {r.stale ? <span className="muted"> · stale (the head moved on)</span> : null}
            </dd>
          </dl>
          <section aria-labelledby="qa-scenarios">
            <h2 id="qa-scenarios">Scenarios</h2>
            {scenarios.length ? (
              <table aria-labelledby="qa-scenarios">
                <thead>
                  <tr>
                    <th>Scenario</th>
                    <th>Status</th>
                    <th>Expected</th>
                    <th>Actual</th>
                    <th>Evidence</th>
                  </tr>
                </thead>
                <tbody>
                  {scenarios.map((s, n) => (
                    <tr key={n}>
                      <td>
                        <AgentText text={s.name} />
                      </td>
                      <td>
                        <StatusBadge status={s.status === 'pass' ? 'PASSED' : s.status === 'fail' ? 'FAILED' : s.status} label={humanize(s.status || 'unknown')} />
                      </td>
                      <td>
                        <AgentText text={s.expected} />
                      </td>
                      <td>
                        <AgentText text={s.actual} />
                      </td>
                      <td>{s.testRunId ? <Link to={`/test-runs/${s.testRunId}`}>Test run</Link> : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="muted">None.</p>
            )}
          </section>
          <section aria-labelledby="qa-bugs">
            <h2 id="qa-bugs">Bug reports</h2>
            {r.bugReports.length ? (
              <table aria-labelledby="qa-bugs">
                <thead>
                  <tr>
                    <th>Bug</th>
                    <th>Severity</th>
                    <th>Status</th>
                    <th>Reproduced</th>
                    <th>Evidence</th>
                  </tr>
                </thead>
                <tbody>
                  {r.bugReports.map((b) => (
                    <tr key={b.id}>
                      <td>
                        <AgentText text={b.title} />
                      </td>
                      <td>
                        <StatusBadge status={b.severity} label={b.severity} />
                      </td>
                      <td>{humanize(b.status)}</td>
                      <td>{yesNo(b.reproduced)}</td>
                      <td>{b.testRunId ? <Link to={`/test-runs/${b.testRunId}`}>Test run</Link> : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="muted">None.</p>
            )}
          </section>
        </>
      ) : null}
    </>
  );
}
