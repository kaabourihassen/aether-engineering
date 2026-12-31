import type { ProjectPlan } from '@aether/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { api, unwrap } from '../../api/client';
import { useAuth } from '../../app/auth';
import { actorLabel } from '../../components/actor';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { StatusBadge } from '../../components/StatusBadge';
import { DecisionForm } from './DecisionForm';
import { DocumentReview } from './DocumentReview';
import { KIND_LABEL } from './kinds';
import { PlanReview } from './PlanReview';
import { ReviseForm } from './ReviseForm';
import { revisionOf, RevisionReview } from './RevisionReview';
import { WithdrawForm } from './WithdrawForm';
import { workflowChangeOf, WorkflowChangeReview } from './WorkflowChangeReview';

export function ApprovalPage() {
  const { approvalId = '' } = useParams();
  const detail = useQuery({
    queryKey: ['approval', approvalId],
    queryFn: () => unwrap(api.GET('/api/v1/approvals/{id}', { params: { path: { id: approvalId } } })),
  });
  const [conflict, setConflict] = useState<string | null>(null);
  const owner = useAuth().user?.role === 'owner';
  const [withdrawn, setWithdrawn] = useState(false);
  const a = detail.data;
  const revision = a ? revisionOf(a.details) : null;
  const workflowChange = a ? workflowChangeOf(a.details) : null;
  const revisable = a?.kind === 'architecture' && a.status === 'approved' && a.subject?.type === 'memory_document' && a.subject.status === 'active';
  return (
    <>
      <p>
        <Link to="/approvals">All approvals</Link>
      </p>
      <ErrorAlert error={detail.error} />
      {conflict ? (
        <div role="alert" className="alert">
          {conflict}
        </div>
      ) : null}
      {a ? (
        <>
          <h1>{a.summary}</h1>
          <dl className="facts">
            <dt>Kind</dt>
            <dd>{KIND_LABEL[a.kind]}</dd>
            <dt>Status</dt>
            <dd>
              <StatusBadge status={a.status} />
            </dd>
            <dt>Requested by</dt>
            <dd>{actorLabel(a.requestedBy)}</dd>
            <dt>Requested</dt>
            <dd>{formatDateTime(a.createdAt)}</dd>
            {a.decidedAt ? (
              <>
                <dt>Decided</dt>
                <dd>{formatDateTime(a.decidedAt)}</dd>
              </>
            ) : null}
            {a.decisionNote ? (
              <>
                <dt>Note</dt>
                <dd>{a.decisionNote}</dd>
              </>
            ) : null}
          </dl>
          {revision ? <RevisionReview revision={revision} /> : null}
          {workflowChange ? <WorkflowChangeReview change={workflowChange} /> : null}
          {a.status === 'pending' ? <DecisionForm approvalId={a.id} onConflict={setConflict} /> : null}
          {revisable ? <ReviseForm approvalId={a.id} /> : null}
          {a.kind === 'merge' && a.status === 'approved' && owner ? <WithdrawForm approvalId={a.id} onWithdrawn={() => setWithdrawn(true)} /> : null}
          {withdrawn ? (
            <p role="status" className="card">
              Approval withdrawn: the task goes back to the developer with your note and the open review comments.
            </p>
          ) : null}
          {a.subject?.type === 'project_plan' ? <PlanReview plan={a.subject.plan as unknown as ProjectPlan} /> : null}
          {a.subject?.type === 'memory_document' ? <DocumentReview doc={a.subject} /> : null}
        </>
      ) : null}
    </>
  );
}
