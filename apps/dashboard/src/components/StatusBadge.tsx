const TONE: Record<string, string> = {
  // runs, tasks, approvals, documents
  SUCCEEDED: 'ok', DONE: 'ok', MERGED: 'ok', approved: 'ok', accepted: 'ok', active: 'ok', REVIEW_APPROVED: 'ok', QA_PASSED: 'ok',
  FAILED: 'bad', LOST: 'bad', REJECTED: 'bad', rejected: 'bad', QA_FAILED: 'bad', failed: 'bad', CANCELLED: 'bad',
  NEEDS_HUMAN: 'warn', BLOCKED: 'warn', PAUSED: 'warn', pending: 'warn', CHANGES_REQUESTED: 'warn', AWAITING_HUMAN_APPROVAL: 'warn', proposed: 'warn', draft: 'warn',
  // M6b: reviews, QA, pull requests, findings
  APPROVED: 'ok', APPROVED_WITH_COMMENTS: 'ok', PASS: 'ok', PASS_WITH_FINDINGS: 'ok', PASSED: 'ok', merged: 'ok', fixed: 'ok',
  BLOCK: 'bad', CRITICAL: 'bad', HIGH: 'bad', open: 'warn', MEDIUM: 'warn', closed: 'bad',
  paused: 'warn', archived: 'bad',
  RUNNING: 'info', CLAIMED: 'info', QUEUED: 'info', IN_PROGRESS: 'info', IN_REVIEW: 'info', submitted: 'info', running: 'info',
};

/** "IN_PROGRESS" → "In progress". */
export const humanize = (s: string): string => {
  const t = s.replace(/_/g, ' ').toLowerCase();
  return t.charAt(0).toUpperCase() + t.slice(1);
};

export function StatusBadge({ status, label }: { status: string; label?: string }) {
  const tone = TONE[status];
  return <span className={`badge${tone ? ` badge-${tone}` : ''}`}>{label ?? humanize(status)}</span>;
}
