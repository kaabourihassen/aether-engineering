/**
 * Random-world model of the task state machine for property tests (doc 12 §3). Facts are regenerated every step
 * (the world changes between transitions); only the task's own state persists. Generators are biased towards
 * passing guards so long paths (CREATED → … → DONE) are actually exercised, not just denials.
 */
import * as fc from 'fast-check';
import type { TaskStatus } from '../../../src/database/schema.js';
import { TASK_STATUSES } from '../../../src/database/schema.js';
import type { ActorClass } from '../../../src/workflow/actor-class.js';
import { decide, type Decision, type EvidenceFacts, type TaskFacts } from '../../../src/workflow/task-state-machine.js';

export interface Command {
  to: TaskStatus;
  actor: ActorClass | null;
  reason?: string;
}

const ACTORS: readonly (ActorClass | null)[] = ['PO', 'PM', 'TL', 'DEV', 'REV', 'QA', 'SEC', 'SYS', null];
const sha = () => fc.constantFrom('a', 'a', 'a', 'a', 'a', 'a', 'b');
/** true with probability p. Explicit weights: fc.double favours edge values (0, 1), which skews probabilities. */
const mostly = (p = 0.85) =>
  fc.oneof({ arbitrary: fc.constant(true), weight: Math.round(p * 100) }, { arbitrary: fc.constant(false), weight: Math.round((1 - p) * 100) });

export function arbEvidence(): fc.Arbitrary<EvidenceFacts> {
  return fc.record({
    headSha: sha(),
    commitsAhead: fc.oneof({ arbitrary: fc.integer({ min: 1, max: 5 }), weight: 9 }, { arbitrary: fc.constant(0), weight: 1 }),
    worktreeDirty: mostly(0.1),
    testRunsGreenOnHead: mostly(),
    prExistsOnHead: mostly(),
    ciFailingOnHead: mostly(0.1),
    review: fc.option(
      fc.record({
        outcome: fc.constantFrom('APPROVED', 'APPROVED', 'APPROVED_WITH_COMMENTS', 'CHANGES_REQUESTED', 'REJECTED'),
        headSha: sha(),
        reviewer: fc.constantFrom('code-reviewer', 'code-reviewer', 'code-reviewer', 'backend-developer'),
        author: fc.constant('backend-developer'),
        blockingFindings: fc.constantFrom(0, 0, 0, 1),
      }),
      { freq: 6 },
    ),
    security: fc.record({
      required: mostly(0.3),
      verdict: fc.constantFrom(null, null, 'PASS', 'PASS_WITH_FINDINGS', 'BLOCK'),
      headSha: fc.option(sha(), { freq: 4 }),
      blockingFindings: fc.constantFrom(0, 0, 0, 1),
    }),
    qa: fc.option(
      fc.record({
        verdict: fc.constantFrom('PASSED', 'PASSED', 'FAILED'),
        headSha: sha(),
        allCriteriaVerified: mostly(),
        bugCount: fc.constantFrom(0, 1, 2),
      }),
      { freq: 6 },
    ),
    merge: fc.option(fc.record({ mergedSha: sha(), approvalBoundSha: sha(), approvedByHuman: mostly() }), { freq: 6 }),
  });
}

/** World facts for one step; `task` is overwritten by the model's persistent state. */
export function arbFacts(opts: { evidence?: 'random' | 'none' } = {}): fc.Arbitrary<TaskFacts> {
  return fc.record({
    task: fc.record({
      kind: fc.constant('task' as const),
      status: fc.constant<TaskStatus>('CREATED'),
      statusBeforeBlock: fc.constant<TaskStatus | null>(null),
      blockedReason: fc.constant<string | null>(null),
      reviewCycles: fc.constant(0),
      qaCycles: fc.constant(0),
      requiredRole: fc.constantFrom('backend', 'backend', 'backend', null),
      createdByPO: mostly(0.7),
    }),
    parentPlanApproved: mostly(0.5),
    criteriaCount: fc.constantFrom(1, 1, 1, 2, 0),
    repository: fc.constantFrom({ enabled: true }, { enabled: true }, { enabled: true }, { enabled: false }, null),
    dependencyStatuses: fc.array(fc.constantFrom<TaskStatus>('DONE', 'MERGED', 'DONE', 'IN_PROGRESS'), { maxLength: 2 }),
    pendingScopeChange: mostly(0.1),
    pendingArchitecture: mostly(0.1),
    projectPaused: mostly(0.1),
    assignedAuthor: fc.constantFrom('backend-developer', 'backend-developer', 'backend-developer', null),
    mergedPullRequest: mostly(0.5),
    evidence: opts.evidence === 'none' ? fc.constant(null) : fc.option(arbEvidence(), { freq: 9 }),
    approval: fc.option(
      fc.record({
        kind: fc.constantFrom('merge', 'resume_escalated', 'scope_change'),
        status: fc.constantFrom('pending' as const, 'approved' as const, 'rejected' as const),
        decidedByHuman: mostly(0.8),
      }),
      { freq: 2 },
    ),
  });
}

/** Plausible next targets per state (test-side, for coverage only; decide() remains the authority). */
const NEXT: Partial<Record<TaskStatus, TaskStatus[]>> = {
  CREATED: ['PLANNING'],
  PLANNING: ['READY'],
  READY: ['ASSIGNED'],
  ASSIGNED: ['IN_PROGRESS'],
  IN_PROGRESS: ['IMPLEMENTATION_COMPLETE'],
  IMPLEMENTATION_COMPLETE: ['PR_OPEN'],
  PR_OPEN: ['IN_REVIEW'],
  IN_REVIEW: ['REVIEW_APPROVED', 'REVIEW_APPROVED', 'CHANGES_REQUESTED', 'REJECTED'],
  CHANGES_REQUESTED: ['IN_PROGRESS'],
  REVIEW_APPROVED: ['QA_IN_PROGRESS', 'QA_IN_PROGRESS', 'IN_REVIEW'],
  QA_IN_PROGRESS: ['QA_PASSED', 'QA_PASSED', 'QA_FAILED', 'IN_REVIEW'],
  QA_FAILED: ['IN_PROGRESS', 'IN_REVIEW'],
  QA_PASSED: ['AWAITING_HUMAN_APPROVAL', 'AWAITING_HUMAN_APPROVAL', 'IN_REVIEW'],
  AWAITING_HUMAN_APPROVAL: ['MERGED', 'MERGED', 'CHANGES_REQUESTED', 'IN_REVIEW'],
  MERGED: ['DONE'],
  FAILED: ['READY'],
};
const NATURAL_ACTOR: Partial<Record<TaskStatus, ActorClass>> = {
  PLANNING: 'PM', READY: 'TL', IMPLEMENTATION_COMPLETE: 'DEV', BLOCKED: 'PM', CANCELLED: 'PO',
};

/** A command chooser: mostly the plausible next step with its natural actor, sometimes a fully random command. */
export function arbCommand(): fc.Arbitrary<(state: ModelState) => Command> {
  return fc
    .record({
      mode: fc.oneof(
        { arbitrary: fc.constant('random' as const), weight: 15 },
        { arbitrary: fc.constant('block' as const), weight: 5 },
        { arbitrary: fc.constant('cancel' as const), weight: 2 },
        { arbitrary: fc.constant('natural' as const), weight: 78 },
      ),
      i: fc.nat(),
      randomTo: fc.constantFrom(...TASK_STATUSES),
      randomActor: fc.constantFrom(...ACTORS),
      reason: fc.constantFrom(undefined, '', 'waiting on input'),
    })
    .map(({ mode, i, randomTo, randomActor, reason }) => (state: ModelState): Command => {
      if (mode === 'random') return { to: randomTo, actor: randomActor, reason };
      if (mode === 'block') return { to: 'BLOCKED', actor: 'PM', reason: 'waiting on input' };
      if (mode === 'cancel') return { to: 'CANCELLED', actor: 'PO' };
      if (state.status === 'BLOCKED' && state.statusBeforeBlock) return { to: state.statusBeforeBlock, actor: i % 2 ? 'PO' : 'PM' };
      const options = NEXT[state.status] ?? [randomTo];
      const to = options[i % options.length]!;
      let actor: ActorClass = NATURAL_ACTOR[to] ?? 'SYS';
      if (state.status === 'FAILED' && to === 'READY') actor = 'PO';
      if (state.status === 'AWAITING_HUMAN_APPROVAL' && to === 'CHANGES_REQUESTED') actor = 'PO';
      return { to, actor, reason };
    });
}

export interface ModelState {
  status: TaskStatus;
  statusBeforeBlock: TaskStatus | null;
  blockedReason: string | null;
  reviewCycles: number;
  qaCycles: number;
}

export interface LogEntry {
  from: ModelState;
  command: Command;
  facts: TaskFacts;
  decision: Extract<Decision, { ok: true }>;
}

export const initialState = (): ModelState => ({ status: 'CREATED', statusBeforeBlock: null, blockedReason: null, reviewCycles: 0, qaCycles: 0 });

/** Applies one step; returns the decision and mutates `state` on success (mirrors WorkflowService's persistence). */
export function step(state: ModelState, world: TaskFacts, command: Command): { facts: TaskFacts; decision: Decision } {
  const facts: TaskFacts = { ...world, task: { ...world.task, ...state } };
  const decision = decide(facts, command.to, command.actor, command.reason);
  if (decision.ok) {
    if (decision.to === 'BLOCKED') {
      state.statusBeforeBlock = state.status;
      state.blockedReason = decision.blockedReason ?? null;
    } else if (state.status === 'BLOCKED') {
      state.statusBeforeBlock = null;
      state.blockedReason = null;
    }
    state.reviewCycles += decision.increments?.reviewCycles ?? 0;
    state.qaCycles += decision.increments?.qaCycles ?? 0;
    state.status = decision.to;
  }
  return { facts, decision };
}
