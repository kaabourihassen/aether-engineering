import type { Approval } from '../../api/types';

export const KIND_LABEL: Record<Approval['kind'], string> = {
  plan: 'Plan', architecture: 'ADR', requirements: 'Requirements', scope_change: 'Scope change', sensitive_operation: 'Sensitive operation',
  merge: 'Merge', release: 'Release', deployment: 'Deployment', resume_escalated: 'Resume escalated run',
};

export const pendingApprovalsKey = ['approvals', { status: 'pending' }] as const;
