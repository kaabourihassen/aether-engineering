import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { api, unwrap } from '../../api/client';
import type { PlanSummary } from '../../api/types';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { StatusBadge } from '../../components/StatusBadge';

const ARCHITECTURE: Record<PlanSummary['architecture'], { label: string; tone: string }> = {
  none: { label: 'Not started', tone: '' },
  running: { label: 'Architecture in progress', tone: 'running' },
  awaiting_adrs: { label: 'ADRs await your decision', tone: 'pending' },
  accepted: { label: 'Architecture accepted', tone: 'accepted' },
  failed: { label: 'Architecture failed', tone: 'failed' },
};

export function PlansTab({ projectId }: { projectId: string }) {
  const key = ['plans', projectId];
  const plans = useQuery({
    queryKey: key,
    queryFn: () => unwrap(api.GET('/api/v1/projects/{id}/plans', { params: { path: { id: projectId } } })),
    refetchInterval: 5000,
  });
  return (
    <>
      <h2>Plans</h2>
      <ErrorAlert error={plans.error} />
      {plans.data?.items.length === 0 ? <p className="muted">No plan yet: submit a requirements revision and the project manager drafts one.</p> : null}
      {plans.data?.items.map((p) => <PlanCard key={p.id} plan={p} projectId={projectId} queryKey={key} />)}
    </>
  );
}

function PlanCard({ plan, projectId, queryKey }: { plan: PlanSummary; projectId: string; queryKey: unknown[] }) {
  const qc = useQueryClient();
  const resume = useMutation({
    mutationFn: () => unwrap(api.POST('/api/v1/projects/{id}/plans/{planId}/resume', { params: { path: { id: projectId, planId: plan.id } } })),
    onSettled: () => qc.invalidateQueries({ queryKey }),
  });
  const arch = ARCHITECTURE[plan.architecture];
  return (
    <article className="card plan" aria-label={`Plan of ${formatDateTime(plan.createdAt)}`}>
      <div className="row">
        <StatusBadge status={plan.status} />
        <span className="muted">{formatDateTime(plan.createdAt)}</span>
        {plan.status === 'pending' && plan.approvalId ? <Link to={`/approvals/${plan.approvalId}`}>Review the plan</Link> : null}
      </div>
      <dl className="facts">
        <dt>Scope</dt>
        <dd>
          {plan.epics} epics, {plan.stories} stories
        </dd>
        <dt>Architecture</dt>
        <dd>
          <StatusBadge status={arch.tone} label={arch.label} />
          {plan.pendingAdrs > 0 ? (
            <>
              {' '}
              <Link to="/approvals">{plan.pendingAdrs} ADR(s) to review</Link>
            </>
          ) : null}
        </dd>
        <dt>Stories broken down</dt>
        <dd>
          {plan.storiesBrokenDown} / {plan.stories}
        </dd>
        <dt>Tech Lead</dt>
        <dd>{plan.tlRunning ? 'working' : 'idle'}</dd>
      </dl>
      {plan.lastFailure ? (
        <p className="alert">
          {plan.lastFailure.action === 'architecture.failed' ? 'The architecture run failed after its retries.' : 'A story breakdown failed after its retries.'}{' '}
          {formatDateTime(plan.lastFailure.at)}
        </p>
      ) : null}
      {plan.canResume ? (
        <button type="button" disabled={resume.isPending} onClick={() => resume.mutate()}>
          Resume
        </button>
      ) : null}
      <ErrorAlert error={resume.error} />
    </article>
  );
}
