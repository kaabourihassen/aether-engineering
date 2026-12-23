import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { api, unwrap } from '../../api/client';
import { shortSha } from '../../components/AgentText';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime, formatDuration, formatInt } from '../../components/format';

const yesNo = (v: boolean) => (v ? 'Yes' : 'No');
const count = (n: number | null) => (n === null ? '—' : formatInt(n));

/** A signed test run record (doc 11): its facts and its artifacts, each downloadable (redacted, as an attachment). */
export function TestRunPage() {
  const { testRunId = '' } = useParams();
  const run = useQuery({ queryKey: ['test-run', testRunId], queryFn: () => unwrap(api.GET('/api/v1/test-runs/{id}', { params: { path: { id: testRunId } } })) });
  const r = run.data;
  return (
    <>
      <ErrorAlert error={run.error} />
      {r ? (
        <>
          <h1>Test run — {r.suite}</h1>
          <dl className="facts">
            {r.taskId ? (
              <>
                <dt>Task</dt>
                <dd>
                  <Link to={`/tasks/${r.taskId}`}>Task</Link>
                </dd>
              </>
            ) : null}
            <dt>Run by</dt>
            <dd>
              <Link to={`/runs/${r.runId}`}>Agent run</Link>
            </dd>
            <dt>Command</dt>
            <dd>
              <code>{r.argv.join(' ')}</code>
            </dd>
            <dt>Exit code</dt>
            <dd>{r.exitCode ?? '—'}</dd>
            <dt>Passed / failed / skipped</dt>
            <dd>
              {count(r.passed)} / {count(r.failed)} / {count(r.skipped)}
            </dd>
            <dt>Duration</dt>
            <dd>{formatDuration(r.durationMs)}</dd>
            <dt>Head</dt>
            <dd>
              <code>{shortSha(r.headSha)}</code>
            </dd>
            <dt>Sandbox image</dt>
            <dd>
              <code>{r.sandboxImage}</code>
            </dd>
            <dt>Started</dt>
            <dd>{formatDateTime(r.startedAt)}</dd>
            <dt>Timed out</dt>
            <dd>{yesNo(r.timedOut)}</dd>
            <dt>Dirty tree</dt>
            <dd>{yesNo(r.dirty)}</dd>
            <dt>Scripts changed</dt>
            <dd>{yesNo(r.scriptsChanged)}</dd>
            <dt>Fresh install</dt>
            <dd>{yesNo(r.freshInstall)}</dd>
          </dl>
          <h2 id="tr-artifacts">Artifacts</h2>
          {r.artifacts.length ? (
            <table aria-labelledby="tr-artifacts">
              <thead>
                <tr>
                  <th>Output</th>
                  <th>Type</th>
                  <th>Size (bytes)</th>
                  <th>SHA-256</th>
                  <th>Redacted</th>
                  <th>File</th>
                </tr>
              </thead>
              <tbody>
                {r.artifacts.map((a) => (
                  <tr key={a.id}>
                    <td>{a.role}</td>
                    <td>{a.mediaType}</td>
                    <td>{formatInt(a.sizeBytes)}</td>
                    <td>
                      <code title={a.sha256}>{a.sha256.slice(0, 12)}</code>
                    </td>
                    <td>{yesNo(a.redacted)}</td>
                    <td>
                      <a href={`/api/v1/artifacts/${a.id}/content`} download>
                        Download {a.role}
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted">None.</p>
          )}
        </>
      ) : null}
    </>
  );
}
