/**
 * The task state machine of doc 12, as data plus guard functions. Pure: no I/O, no clock, no randomness.
 * WorkflowService loads TaskFacts from the database, calls `decide`, and persists the result atomically.
 *
 * Guards that need evidence from later milestones (test runs, PRs, reviews, QA, merges) read `facts.evidence`,
 * which the database loader returns as null until those sources exist: they fail closed (IN-13).
 */
import type { TaskStatus } from '../database/schema.js';
import type { ActorClass } from './actor-class.js';

export interface EvidenceFacts {
  headSha: string;
  /** M3e: commits on the task branch not on its base, and uncommitted changes, as the executor last reported. */
  commitsAhead: number;
  worktreeDirty: boolean;
  testRunsGreenOnHead: boolean;
  prExistsOnHead: boolean;
  /** IN-85: a stored check suite on the head SHA concluded failure, timed_out, cancelled or action_required. */
  ciFailingOnHead: boolean;
  /** IN-140: `openFindings` counts every open finding of the review, blocking or not (comments to resolve). */
  review: { outcome: string; headSha: string; reviewer: string; author: string; blockingFindings: number; openFindings?: number } | null;
  /**
   * M5c (IN-102, IN-105): `required` when the PR's current head was classified security-sensitive; the latest
   * non-stale security review's verdict and head, and its open CRITICAL/HIGH findings.
   */
  security: { required: boolean; verdict: 'PASS' | 'PASS_WITH_FINDINGS' | 'BLOCK' | null; headSha: string | null; blockingFindings: number; openFindings?: number };
  qa: { verdict: 'PASSED' | 'FAILED'; headSha: string; allCriteriaVerified: boolean; bugCount: number } | null;
  merge: { mergedSha: string; approvalBoundSha: string; approvedByHuman: boolean } | null;
}

export interface TaskFacts {
  task: {
    kind: 'epic' | 'story' | 'task';
    status: TaskStatus;
    statusBeforeBlock: TaskStatus | null;
    blockedReason: string | null;
    reviewCycles: number;
    qaCycles: number;
    /** IN-140: rounds in which passing reviews' comments went back to the developer (T9C). */
    commentRounds?: number;
    requiredRole: string | null;
    createdByPO: boolean;
  };
  parentPlanApproved: boolean;
  criteriaCount: number;
  repository: { enabled: boolean } | null;
  dependencyStatuses: TaskStatus[];
  pendingScopeChange: boolean;
  /** A pending `architecture` approval or an unfinished TL architecture run in the project (IN-35). */
  pendingArchitecture: boolean;
  projectPaused: boolean;
  assignedAuthor: string | null;
  /** A pull request of the task that GitHub reports merged (T19; the write workspace is gone after T17). */
  mergedPullRequest: boolean;
  evidence: EvidenceFacts | null;
  /** The approval named by the caller (loaded from the DB, never trusted from the payload). */
  approval: {
    kind: string;
    status: 'pending' | 'approved' | 'rejected';
    /** Decided by a human owner (the PO); other roles never count. */
    decidedByHuman: boolean;
    /** Why this approval cannot authorise anything (expired, already used); unset when usable. */
    unusable?: string;
  } | null;
}

export type TransitionId = `T${number}` | 'T9C' | 'T18M' | 'T22D' | 'REOPEN';
export interface Effect {
  type: string;
  payload?: Record<string, unknown>;
}
export type Decision =
  | {
      ok: true;
      transition: TransitionId;
      to: TaskStatus;
      effects: Effect[];
      /** Counters the transition increments (T9, T14). */
      increments?: { reviewCycles?: number; qaCycles?: number; commentRounds?: number };
      /** Set when the transition lands in BLOCKED (T21, or the T11/T15 escalation redirect). */
      blockedReason?: string;
      /** Counters reset to 0: the PO resuming an ESCALATED block restarts the cycle that escalated it (T22). */
      resetCounters?: Array<'reviewCycles' | 'qaCycles'>;
    }
  | { ok: false; code: 'INVALID_TRANSITION' | 'ACTOR_NOT_PERMITTED' | 'GUARD_FAILED'; detail: string };

export const TERMINAL: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['DONE', 'REJECTED', 'CANCELLED']);
export const MAX_CYCLES = 3;
export const ESCALATED = 'ESCALATED';
/** IN-140: comment rounds before the remaining comments go on to QA and the PO's merge approval. */
export const MAX_COMMENT_ROUNDS = 2;
/** A task blocked because its task or project budget is spent (M7c, TH10): the PO owns budgets, so only the PO lifts it. */
export const BUDGET_EXCEEDED = 'BUDGET_EXCEEDED';

type Guard = (f: TaskFacts, reason?: string) => string | null;
type From = TaskStatus | readonly TaskStatus[] | '*nonTerminal' | '*blockable';

interface TransitionDef {
  id: TransitionId;
  from: From;
  /** Target status; 'statusBeforeBlock' resolves from the facts (T22). */
  to: TaskStatus | 'statusBeforeBlock';
  actors: readonly ActorClass[];
  guards: readonly Guard[];
  effects: readonly Effect[];
  increments?: { reviewCycles?: number; qaCycles?: number; commentRounds?: number };
  /** Counter that redirects the transition to BLOCKED(ESCALATED) once it reaches MAX_CYCLES (T11, T15). */
  escalateOn?: 'reviewCycles' | 'qaCycles';
  /** Applies to epics and stories as well as tasks. */
  allKinds?: boolean;
}

// ───────────── Guards ─────────────
const need = (cond: boolean, detail: string): string | null => (cond ? null : detail);
const ev = (f: TaskFacts) => f.evidence;
const noEvidence = 'evidence source unavailable';

const parentPlanOrPO: Guard = (f) => need(f.task.createdByPO || f.parentPlanApproved, 'task needs an approved parent plan or PO creation');
const hasCriteria: Guard = (f) => need(f.criteriaCount >= 1, 'task has no acceptance criteria');
const hasRole: Guard = (f) => need(f.task.requiredRole !== null, 'required_role is not set');
const repoEnabled: Guard = (f) => need(f.repository?.enabled === true, 'repository is not set or not enabled');
const depsDone: Guard = (f) =>
  need(f.dependencyStatuses.every((s) => s === 'MERGED' || s === 'DONE'), 'dependencies are not all MERGED/DONE');
const noScopeChange: Guard = (f) => need(!f.pendingScopeChange, 'a scope-change approval is pending');
/** IN-35 (M2 AC 5): no task becomes READY while the project's architecture is undecided. */
const noPendingArchitecture: Guard = (f) =>
  need(!f.pendingArchitecture, 'an architecture approval (ADR) is pending or the architecture is being revised');
const READY_GUARDS: readonly Guard[] = [hasCriteria, hasRole, repoEnabled, depsDone, noScopeChange, noPendingArchitecture];

const projectActive: Guard = (f) => need(!f.projectPaused, 'project is paused');
const hasAuthor: Guard = (f) => need(f.assignedAuthor !== null, 'no author assignment');
const hasEvidence: Guard = (f) => need(ev(f) !== null, noEvidence);
/** T19 (M5d): doc 12's post-merge checks (default-branch CI, release linkage) are later work; the merge is the fact. */
const mergedPullRequest: Guard = (f) => need(f.mergedPullRequest, 'no merged pull request');
const testsGreen: Guard = (f) => need(ev(f)?.testRunsGreenOnHead === true, 'no green test run on the current head SHA');
const aheadOfBase: Guard = (f) => need((ev(f)?.commitsAhead ?? 0) >= 1, 'branch has no commit ahead of base');
const cleanWorktree: Guard = (f) => need(ev(f)?.worktreeDirty === false, 'worktree has uncommitted changes');
const prOnHead: Guard = (f) => need(ev(f)?.prExistsOnHead === true, 'no pull request on the current head SHA');

/** Doc 05 §5.9: a BLOCK, or any open CRITICAL/HIGH finding, at the head blocks REVIEW_APPROVED. */
const securityBlocks = (e: EvidenceFacts): boolean =>
  e.security.headSha === e.headSha && (e.security.verdict === 'BLOCK' || e.security.blockingFindings > 0);
/**
 * IN-140 (PO decision, 2026-12-28): passing reviews that leave open comments (APPROVED_WITH_COMMENTS findings, a
 * PASS_WITH_FINDINGS security review's findings) send the task back to the developer before QA, for up to
 * MAX_COMMENT_ROUNDS rounds; after that the remaining comments go on to QA and the PO's merge approval.
 */
const hasCommentsToResolve = (f: TaskFacts): boolean => {
  const e = f.evidence;
  if (!e?.review || e.review.headSha !== e.headSha) return false;
  if ((f.task.commentRounds ?? 0) >= MAX_COMMENT_ROUNDS) return false;
  const security = e.security.headSha === e.headSha ? (e.security.openFindings ?? 0) : 0;
  return (e.review.openFindings ?? 0) + security > 0;
};
const reviewApproved: Guard = (f) => {
  const e = ev(f);
  if (!e?.review) return noEvidence;
  const r = e.review;
  if (r.outcome !== 'APPROVED' && r.outcome !== 'APPROVED_WITH_COMMENTS') return `review outcome is ${r.outcome}`;
  if (r.headSha !== e.headSha) return 'review is not on the current head SHA';
  if (r.reviewer === r.author) return 'reviewer is the author (no self-approval)';
  if (r.blockingFindings > 0) return 'blocking review findings are open';
  if (securityBlocks(e)) return 'security review blocks';
  // Doc 12 T8: "if security review required: SEC verdict ∈ {PASS, PASS_WITH_FINDINGS} at same SHA".
  if (e.security.required && (e.security.headSha !== e.headSha || e.security.verdict === null)) return 'security review pending';
  if (hasCommentsToResolve(f)) return 'open review comments to resolve first (T9C)';
  return null;
};
/** T9C: the reviews pass (T8's other guards hold) but leave comments, and comment rounds are left. */
const commentsToResolve: Guard = (f) => {
  if (!hasCommentsToResolve(f)) return 'no review comments to resolve';
  const approvedOtherwise = reviewApproved({ ...f, task: { ...f.task, commentRounds: MAX_COMMENT_ROUNDS } });
  return approvedOtherwise;
};
const changesRequested: Guard = (f) => {
  const e = ev(f);
  if (!e) return noEvidence;
  return need(e.review?.outcome === 'CHANGES_REQUESTED' || securityBlocks(e), 'no change request or security block');
};
const reviewRejected: Guard = (f) => need(ev(f)?.review?.outcome === 'REJECTED', 'review did not reject');
/** The approval the caller named, decided by a human (the PO) with the given outcome and for this purpose. */
const humanDecided =
  (kind: string, status: 'approved' | 'rejected'): Guard =>
  (f) => {
    const a = f.approval;
    if (a?.unusable) return a.unusable;
    if (!a || !a.decidedByHuman) return `needs a ${kind} approval decided by the PO`;
    if (a.kind !== kind) return `needs a ${kind} approval, got ${a.kind}`;
    return need(a.status === status, `the ${kind} approval is ${a.status}, not ${status}`);
  };
const scopeChangeApproved = humanDecided('scope_change', 'approved');
const resumeApproved = humanDecided('resume_escalated', 'approved');
/** T24: the PO chose "fail" on the escalation, i.e. declined to resume it. */
const resumeDeclined = humanDecided('resume_escalated', 'rejected');
const qaPassed: Guard = (f) => {
  const e = ev(f);
  if (!e?.qa) return noEvidence;
  if (e.qa.verdict !== 'PASSED') return 'QA verdict is not PASSED';
  if (e.qa.headSha !== e.headSha) return 'QA is not on the current head SHA';
  return need(e.qa.allCriteriaVerified, 'not every acceptance criterion has a verified test run');
};
const qaFailed: Guard = (f) => {
  const q = ev(f)?.qa;
  if (!q) return noEvidence;
  return need(q.verdict === 'FAILED' && q.bugCount >= 1, 'QA failure needs at least one bug report');
};
const mergeApprovalPending: Guard = (f) => need(f.approval?.kind === 'merge' && f.approval.status === 'pending', 'no pending merge approval');
const mergeApprovalRejected: Guard = (f) =>
  need(f.approval?.kind === 'merge' && f.approval.status === 'rejected' && f.approval.decidedByHuman, 'merge approval was not rejected by the PO');
/** Invariants 2 and 3: merged SHA = human-approved SHA = reviewed SHA = QA'd SHA. */
const mergedAsApproved: Guard = (f) => {
  const e = ev(f);
  const m = e?.merge;
  if (!m) return noEvidence;
  if (!m.approvedByHuman) return 'merge approval was not decided by a human';
  if (m.mergedSha !== m.approvalBoundSha) return 'merged SHA differs from the approved SHA';
  if (e?.review?.headSha !== m.mergedSha) return 'merged SHA differs from the reviewed SHA';
  return need(e.qa?.headSha === m.mergedSha, "merged SHA differs from the QA'd SHA");
};
const headMoved: Guard = (f) => {
  const e = ev(f);
  if (!e) return noEvidence;
  const recorded = [e.review?.headSha, e.qa?.headSha, e.merge?.approvalBoundSha].filter((s): s is string => !!s);
  return need(recorded.some((s) => s !== e.headSha), 'PR head SHA has not changed');
};
const ciNotFailing: Guard = (f) => need(ev(f)?.ciFailingOnHead !== true, 'CI checks are failing on the head SHA');
const reasonGiven: Guard = (_f, reason) => need(!!reason?.trim(), 'a reason is required');
const AFTER_PR: readonly TaskStatus[] = ['PR_OPEN', 'IN_REVIEW', 'REVIEW_APPROVED', 'QA_IN_PROGRESS', 'QA_FAILED', 'QA_PASSED', 'AWAITING_HUMAN_APPROVAL'];
/** IN-159: T22D only for a block after the PR opened, and never past an escalation or a budget stop. */
const blockedAfterPr: Guard = (f) => {
  if (f.task.blockedReason === ESCALATED || f.task.blockedReason === BUDGET_EXCEEDED) return `a ${f.task.blockedReason} block is lifted through its own approval`;
  return need(!!f.task.statusBeforeBlock && AFTER_PR.includes(f.task.statusBeforeBlock), 'the task was blocked before its pull request opened');
};
const pmNeedsApproval =
  (actor: ActorClass | null): Guard =>
  (f) =>
    actor === 'PM' ? scopeChangeApproved(f) : null;

/** Guards a state requires on entry, re-checked when T22 restores it from BLOCKED. */
const ENTRY_GUARDS: Partial<Record<TaskStatus, readonly Guard[]>> = {
  READY: READY_GUARDS,
  IMPLEMENTATION_COMPLETE: [hasEvidence, aheadOfBase, cleanWorktree, testsGreen],
  PR_OPEN: [prOnHead],
  REVIEW_APPROVED: [reviewApproved],
  QA_PASSED: [qaPassed],
  MERGED: [mergedAsApproved],
};

// ───────────── Transition table (doc 12 §2) ─────────────
const ACTIVE: readonly TaskStatus[] = ['ASSIGNED', 'IN_PROGRESS', 'IN_REVIEW', 'QA_IN_PROGRESS'];
export const REVIEWED: readonly TaskStatus[] = ['REVIEW_APPROVED', 'QA_IN_PROGRESS', 'QA_FAILED', 'QA_PASSED', 'AWAITING_HUMAN_APPROVAL'];
const ANY_AGENT_SYS_PO: readonly ActorClass[] = ['PO', 'PM', 'TL', 'DEV', 'REV', 'QA', 'SEC', 'SYS'];

const TABLE: readonly TransitionDef[] = [
  { id: 'T1', from: 'CREATED', to: 'PLANNING', actors: ['SYS', 'PM', 'TL'], guards: [parentPlanOrPO], effects: [] },
  { id: 'T2', from: 'PLANNING', to: 'READY', actors: ['TL', 'PO', 'SYS'], guards: READY_GUARDS, effects: [{ type: 'scheduler.notify' }] },
  { id: 'T3', from: 'READY', to: 'ASSIGNED', actors: ['SYS'], guards: [projectActive, hasAuthor], effects: [{ type: 'workspace.provision' }] },
  { id: 'T4', from: 'ASSIGNED', to: 'IN_PROGRESS', actors: ['SYS'], guards: [hasAuthor, hasEvidence], effects: [] },
  { id: 'T5', from: 'IN_PROGRESS', to: 'IMPLEMENTATION_COMPLETE', actors: ['DEV'], guards: [hasEvidence, aheadOfBase, cleanWorktree, testsGreen], effects: [{ type: 'github.pr.ensure' }] },
  { id: 'T6', from: 'IMPLEMENTATION_COMPLETE', to: 'PR_OPEN', actors: ['SYS'], guards: [prOnHead], effects: [{ type: 'runs.review' }] },
  { id: 'T7', from: 'PR_OPEN', to: 'IN_REVIEW', actors: ['SYS'], guards: [hasEvidence, prOnHead], effects: [] },
  { id: 'T8', from: 'IN_REVIEW', to: 'REVIEW_APPROVED', actors: ['SYS'], guards: [reviewApproved, ciNotFailing], effects: [{ type: 'runs.qa' }] },
  {
    id: 'T9', from: 'IN_REVIEW', to: 'CHANGES_REQUESTED', actors: ['SYS'], guards: [changesRequested],
    effects: [{ type: 'workflow.changes_requested' }], increments: { reviewCycles: 1 },
  },
  {
    id: 'T9C', from: 'IN_REVIEW', to: 'CHANGES_REQUESTED', actors: ['SYS'], guards: [commentsToResolve],
    effects: [{ type: 'workflow.changes_requested' }], increments: { commentRounds: 1 },
  },
  { id: 'T10', from: 'IN_REVIEW', to: 'REJECTED', actors: ['SYS'], guards: [reviewRejected, scopeChangeApproved], effects: [{ type: 'github.pr.close' }, { type: 'notify.tl' }, { type: 'workspace.teardown' }] },
  { id: 'T11', from: 'CHANGES_REQUESTED', to: 'IN_PROGRESS', actors: ['SYS'], guards: [], effects: [{ type: 'runs.dev' }], escalateOn: 'reviewCycles' },
  { id: 'T12', from: 'REVIEW_APPROVED', to: 'QA_IN_PROGRESS', actors: ['SYS'], guards: [hasEvidence, ciNotFailing], effects: [] },
  { id: 'T13', from: 'QA_IN_PROGRESS', to: 'QA_PASSED', actors: ['SYS'], guards: [qaPassed], effects: [{ type: 'approvals.request_merge' }] },
  { id: 'T14', from: 'QA_IN_PROGRESS', to: 'QA_FAILED', actors: ['SYS'], guards: [qaFailed], effects: [], increments: { qaCycles: 1 } },
  { id: 'T15', from: 'QA_FAILED', to: 'IN_PROGRESS', actors: ['SYS'], guards: [], effects: [{ type: 'runs.dev' }], escalateOn: 'qaCycles' },
  { id: 'T16', from: 'QA_PASSED', to: 'AWAITING_HUMAN_APPROVAL', actors: ['SYS'], guards: [mergeApprovalPending], effects: [{ type: 'notify.po' }] },
  {
    id: 'T17', from: 'AWAITING_HUMAN_APPROVAL', to: 'MERGED', actors: ['SYS'], guards: [mergedAsApproved],
    effects: [{ type: 'workspace.teardown' }, { type: 'memory.task_summary' }],
  },
  { id: 'T18', from: 'AWAITING_HUMAN_APPROVAL', to: 'CHANGES_REQUESTED', actors: ['PO'], guards: [mergeApprovalRejected], effects: [{ type: 'workflow.changes_requested' }] },
  // IN-149: GitHub refused the approved merge for conflicts with the default branch; the platform merged it into the
  // task branch and left the conflicts for the developer (the approval is superseded: the head will change).
  { id: 'T18M', from: 'AWAITING_HUMAN_APPROVAL', to: 'CHANGES_REQUESTED', actors: ['SYS'], guards: [reasonGiven], effects: [{ type: 'workflow.changes_requested' }] },
  { id: 'T19', from: 'MERGED', to: 'DONE', actors: ['SYS'], guards: [mergedPullRequest], effects: [{ type: 'dependents.reevaluate' }] },
  { id: 'T20', from: REVIEWED, to: 'IN_REVIEW', actors: ['SYS'], guards: [headMoved], effects: [{ type: 'reviews.supersede' }] },
  {
    id: 'T21', from: '*blockable', to: 'BLOCKED', actors: ANY_AGENT_SYS_PO, guards: [reasonGiven], allKinds: true,
    effects: [{ type: 'runs.pause' }, { type: 'notify.po' }, { type: 'notify.pm' }],
  },
  { id: 'T22', from: 'BLOCKED', to: 'statusBeforeBlock', actors: ['PO', 'PM'], guards: [], effects: [], allKinds: true },
  // IN-159: the PO sends a task blocked after its PR (a QA question only code can answer, say) back to the developer;
  // the note is the reason, which the developer's run reads with the PO's other notes.
  { id: 'T22D', from: 'BLOCKED', to: 'CHANGES_REQUESTED', actors: ['PO'], guards: [reasonGiven, blockedAfterPr], effects: [{ type: 'workflow.changes_requested' }] },
  { id: 'T23', from: '*nonTerminal', to: 'CANCELLED', actors: ['PO', 'PM'], guards: [], effects: [{ type: 'runs.cancel' }, { type: 'workspace.teardown' }], allKinds: true },
  { id: 'T24', from: ACTIVE, to: 'FAILED', actors: ['SYS'], guards: [resumeDeclined], effects: [{ type: 'notify.po' }] },
  { id: 'REOPEN', from: 'FAILED', to: 'READY', actors: ['PO'], guards: [resumeApproved, ...READY_GUARDS], effects: [{ type: 'scheduler.notify' }] },
];

function fromMatches(from: From, status: TaskStatus): boolean {
  if (from === '*nonTerminal') return !TERMINAL.has(status);
  if (from === '*blockable') return !TERMINAL.has(status) && status !== 'BLOCKED' && status !== 'FAILED';
  return typeof from === 'string' ? from === status : from.includes(status);
}

function targetOf(def: TransitionDef, f: TaskFacts): TaskStatus | null {
  return def.to === 'statusBeforeBlock' ? f.task.statusBeforeBlock : def.to;
}

/** Extra guards a transition needs from its target/actor that the static table cannot express. */
function dynamicGuards(def: TransitionDef, f: TaskFacts, actor: ActorClass | null): Guard[] {
  if (def.id === 'T22') {
    const escalated = f.task.blockedReason === ESCALATED;
    // Unblocking re-checks the restored state's entry guards instead of restoring it blindly (Review Focus 4,
    // invariants 1–4: an evidence-gated state is never re-entered without its evidence).
    const before = f.task.statusBeforeBlock;
    const entry = f.task.kind === 'task' && before ? (ENTRY_GUARDS[before] ?? []) : [];
    return [...(escalated ? [resumeApproved] : []), ...entry];
  }
  if (def.id === 'T23') return [pmNeedsApproval(actor)];
  return [];
}

function actorAllowed(def: TransitionDef, f: TaskFacts, actor: ActorClass | null): boolean {
  if (actor === null || !def.actors.includes(actor)) return false;
  // An ESCALATED block can only be lifted by the PO (doc 12 T22).
  if (def.id === 'T22' && f.task.blockedReason === ESCALATED && actor !== 'PO') return false;
  if (def.id === 'T22' && f.task.blockedReason === BUDGET_EXCEEDED && actor !== 'PO') return false;
  return true;
}

const ESCALATING_COUNTER: Partial<Record<TaskStatus, 'reviewCycles' | 'qaCycles'>> = { CHANGES_REQUESTED: 'reviewCycles', QA_FAILED: 'qaCycles' };
function escalationReset(f: TaskFacts): { resetCounters?: Array<'reviewCycles' | 'qaCycles'> } {
  const counter = f.task.statusBeforeBlock ? ESCALATING_COUNTER[f.task.statusBeforeBlock] : undefined;
  return counter ? { resetCounters: [counter] } : {};
}

export function decide(facts: TaskFacts, to: TaskStatus, actor: ActorClass | null, reason?: string): Decision {
  const status = facts.task.status;
  const candidates = TABLE.filter(
    (d) => (facts.task.kind === 'task' || d.allKinds === true) && fromMatches(d.from, status) && targetOf(d, facts) === to,
  );
  if (candidates.length === 0) {
    return { ok: false, code: 'INVALID_TRANSITION', detail: `${facts.task.kind} cannot move from ${status} to ${to}` };
  }
  const permitted = candidates.filter((d) => actorAllowed(d, facts, actor));
  if (permitted.length === 0) {
    return { ok: false, code: 'ACTOR_NOT_PERMITTED', detail: `${actor ?? 'unknown actor'} may not move a task from ${status} to ${to}` };
  }

  let lastDenial = '';
  for (const def of permitted) {
    const denial = [...def.guards, ...dynamicGuards(def, facts, actor)].map((g) => g(facts, reason)).find((d) => d !== null);
    if (denial) {
      lastDenial = denial;
      continue;
    }
    if (def.escalateOn && facts.task[def.escalateOn] >= MAX_CYCLES) {
      return {
        ok: true, transition: def.id, to: 'BLOCKED', blockedReason: ESCALATED,
        effects: [{ type: 'runs.pause' }, { type: 'notify.po' }, { type: 'notify.pm' }],
      };
    }
    return {
      ok: true,
      transition: def.id,
      to,
      effects: def.effects.map((e) => ({ ...e })),
      ...(def.increments ? { increments: { ...def.increments } } : {}),
      ...(to === 'BLOCKED' ? { blockedReason: reason!.trim() } : {}),
      ...(def.id === 'T22' && facts.task.blockedReason === ESCALATED ? escalationReset(facts) : {}),
    };
  }
  return { ok: false, code: 'GUARD_FAILED', detail: lastDenial };
}
