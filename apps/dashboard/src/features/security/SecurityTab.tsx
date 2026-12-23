import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useId, useState } from 'react';
import { api, unwrap } from '../../api/client';
import type { ProjectSecurityFinding } from '../../api/types';
import { AgentText } from '../../components/AgentText';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { humanize, StatusBadge } from '../../components/StatusBadge';

const STATUSES = ['open', 'fixed', 'false_positive', 'accepted_risk'] as const;
const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const;
type Status = (typeof STATUSES)[number];
type Severity = (typeof SEVERITIES)[number];

const TRIAGE = ['accepted_risk', 'false_positive', 'open'] as const;
type Triage = (typeof TRIAGE)[number];
/** Doc 10 §3: changing what blocks a merge on a CRITICAL or HIGH finding is a sensitive operation (TOTP). */
const STEP_UP = new Set(['CRITICAL', 'HIGH']);

/** IN-109: only a person closes a scanner finding, with a note (owner; TOTP for CRITICAL/HIGH). */
function TriageForm({ finding, onDone }: { finding: ProjectSecurityFinding; onDone: () => void }) {
  const id = useId();
  const [status, setStatus] = useState<Triage>('accepted_risk');
  const [note, setNote] = useState('');
  const [totp, setTotp] = useState('');
  const stepUp = STEP_UP.has(finding.severity);
  const save = useMutation({
    mutationFn: () =>
      unwrap(
        api.PATCH('/api/v1/security-findings/{id}', {
          params: { path: { id: finding.id } },
          body: { status, note: note.trim(), ...(stepUp ? { totpCode: totp } : {}) },
        }),
      ),
    onSuccess: onDone,
  });
  return (
    <form
      aria-label={`Triage ${finding.title}`}
      className="triage"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <label htmlFor={`${id}-status`}>New status</label>
      <select id={`${id}-status`} value={status} onChange={(e) => setStatus(e.target.value as Triage)}>
        {TRIAGE.map((t) => (
          <option key={t} value={t}>
            {humanize(t)}
          </option>
        ))}
      </select>
      <label htmlFor={`${id}-note`}>Note</label>
      <textarea id={`${id}-note`} required maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
      {stepUp ? (
        <>
          <label htmlFor={`${id}-totp`}>Authenticator code</label>
          <input id={`${id}-totp`} required inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} value={totp} onChange={(e) => setTotp(e.target.value)} />
        </>
      ) : null}
      <ErrorAlert error={save.error} />
      <button type="submit" disabled={save.isPending}>
        Save triage
      </button>
    </form>
  );
}

/** The project's security findings, worst first; open ones by default. The owner triages each with a note. */
export function SecurityTab({ projectId }: { projectId: string }) {
  const [status, setStatus] = useState<Status | ''>('open');
  const [severity, setSeverity] = useState<Severity | ''>('');
  const [triaging, setTriaging] = useState<string | null>(null);
  const qc = useQueryClient();
  const query = { ...(status ? { status } : {}), ...(severity ? { severity } : {}) };
  const findings = useQuery({
    queryKey: ['security-findings', projectId, query],
    queryFn: () => unwrap(api.GET('/api/v1/projects/{id}/security-findings', { params: { path: { id: projectId }, query } })),
  });
  const items = findings.data?.items ?? [];
  return (
    <>
      <div className="filters">
        <label>
          Status{' '}
          <select value={status} onChange={(e) => setStatus(e.target.value as Status | '')}>
            <option value="">All</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {humanize(s)}
              </option>
            ))}
          </select>
        </label>{' '}
        <label>
          Severity{' '}
          <select value={severity} onChange={(e) => setSeverity(e.target.value as Severity | '')}>
            <option value="">All</option>
            {SEVERITIES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
      </div>
      <ErrorAlert error={findings.error} />
      {items.length ? (
        <table aria-label="Security findings">
          <thead>
            <tr>
              <th>Severity</th>
              <th>Finding</th>
              <th>Repository</th>
              <th>Where</th>
              <th>Found by</th>
              <th>Status</th>
              <th>Found</th>
              <th>Triage</th>
            </tr>
          </thead>
          <tbody>
            {items.map((f) => (
              <Fragment key={f.id}>
              <tr>
                <td>
                  <StatusBadge status={f.severity} label={f.severity} />
                </td>
                <td>
                  <AgentText text={f.title} />
                  {f.cwe ? <span className="muted"> {f.cwe}</span> : null}
                </td>
                <td>{f.repositoryFullName}</td>
                <td>{f.file ? <code>{f.line ? `${f.file}:${f.line}` : f.file}</code> : '—'}</td>
                <td>{f.scanner ?? 'manual'}</td>
                <td>{humanize(f.status)}</td>
                <td>{formatDateTime(f.createdAt)}</td>
                <td>
                  <button type="button" aria-expanded={triaging === f.id} aria-label={`Triage ${f.title}`} onClick={() => setTriaging((t) => (t === f.id ? null : f.id))}>
                    Triage
                  </button>
                </td>
              </tr>
              {triaging === f.id ? (
                <tr>
                  <td colSpan={8}>
                    <TriageForm
                      finding={f}
                      onDone={() => {
                        setTriaging(null);
                        void qc.invalidateQueries({ queryKey: ['security-findings', projectId] });
                      }}
                    />
                  </td>
                </tr>
              ) : null}
              </Fragment>
            ))}
          </tbody>
        </table>
      ) : findings.isSuccess ? (
        <p className="muted">No security findings.</p>
      ) : null}
    </>
  );
}
