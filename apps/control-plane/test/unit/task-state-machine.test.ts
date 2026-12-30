import type { TaskStatus } from '../../src/database/schema.js';
import { actorClass } from '../../src/workflow/actor-class.js';
import { decide, type EvidenceFacts, type TaskFacts, TERMINAL } from '../../src/workflow/task-state-machine.js';

type Over = Partial<TaskFacts['task']> & Partial<Omit<TaskFacts, 'task'>>;
const TASK_KEYS = ['kind', 'status', 'statusBeforeBlock', 'blockedReason', 'reviewCycles', 'qaCycles', 'commentRounds', 'requiredRole', 'createdByPO'];

/** Minimal facts under which every M2-reachable guard passes; tests override one thing at a time. */
function f(over: Over = {}): TaskFacts {
  const facts: TaskFacts = {
    task: { kind: 'task', status: 'CREATED', statusBeforeBlock: null, blockedReason: null, reviewCycles: 0, qaCycles: 0, commentRounds: 0, requiredRole: 'backend', createdByPO: true },
    parentPlanApproved: false,
    criteriaCount: 1,
    repository: { enabled: true },
    dependencyStatuses: [],
    pendingScopeChange: false,
    pendingArchitecture: false,
    projectPaused: false,
    assignedAuthor: null,
    mergedPullRequest: false,
    evidence: null,
    approval: null,
  };
  for (const [k, v] of Object.entries(over)) {
    if (TASK_KEYS.includes(k)) (facts.task as Record<string, unknown>)[k] = v;
    else (facts as unknown as Record<string, unknown>)[k] = v;
  }
  return facts;
}

const SHA = 'a'.repeat(40);
function ev(over: Partial<EvidenceFacts> = {}): EvidenceFacts {
  return {
    headSha: SHA,
    commitsAhead: 1,
    worktreeDirty: false,
    testRunsGreenOnHead: true,
    prExistsOnHead: true,
    ciFailingOnHead: false,
    review: { outcome: 'APPROVED', headSha: SHA, reviewer: 'code-reviewer', author: 'backend-developer', blockingFindings: 0, openFindings: 0 },
    security: { required: false, verdict: null, headSha: null, blockingFindings: 0, openFindings: 0 },
    qa: { verdict: 'PASSED', headSha: SHA, allCriteriaVerified: true, bugCount: 0 },
    merge: { mergedSha: SHA, approvalBoundSha: SHA, approvedByHuman: true },
    ...over,
  };
}
const approved = (kind: string) => ({ kind, status: 'approved' as const, decidedByHuman: true });
const ok = (to: TaskStatus) => ({ ok: true, to });
const denied = (code: string) => ({ ok: false, code });

describe('actorClass', () => {
  it('maps actors to classes', () => {
    expect(actorClass({ type: 'human', userId: 'u' }, null)).toBe('PO');
    expect(actorClass({ type: 'system', component: 'scheduler' }, null)).toBe('SYS');
    expect(actorClass({ type: 'service', service: 'executor' }, null)).toBe('SYS');
    expect(actorClass({ type: 'agent', agent: 'project-manager', runId: 'r' }, null)).toBe('PM');
    expect(actorClass({ type: 'agent', agent: 'tech-lead', runId: 'r' }, null)).toBe('TL');
    expect(actorClass({ type: 'agent', agent: 'code-reviewer', runId: 'r' }, null)).toBe('REV');
    expect(actorClass({ type: 'agent', agent: 'qa-engineer', runId: 'r' }, null)).toBe('QA');
    expect(actorClass({ type: 'agent', agent: 'security-engineer', runId: 'r' }, null)).toBe('SEC');
    expect(actorClass({ type: 'agent', agent: 'backend-developer', runId: 'r' }, 'backend-developer')).toBe('DEV');
  });
  it('an unassigned developer and anonymous callers have no class', () => {
    expect(actorClass({ type: 'agent', agent: 'backend-developer', runId: 'r' }, null)).toBeNull();
    expect(actorClass({ type: 'agent', agent: 'frontend-developer', runId: 'r' }, 'backend-developer')).toBeNull();
    expect(actorClass({ type: 'anonymous' }, null)).toBeNull();
  });
});

describe('decide — transition table (doc 12 §2)', () => {
  it('T1 CREATED → PLANNING needs an approved parent plan or PO creation', () => {
    expect(decide(f(), 'PLANNING', 'PM')).toMatchObject({ ...ok('PLANNING'), transition: 'T1' });
    expect(decide(f({ createdByPO: false, parentPlanApproved: true }), 'PLANNING', 'TL')).toMatchObject(ok('PLANNING'));
    expect(decide(f({ createdByPO: false }), 'PLANNING', 'SYS')).toMatchObject(denied('GUARD_FAILED'));
    expect(decide(f(), 'PLANNING', 'DEV')).toMatchObject(denied('ACTOR_NOT_PERMITTED'));
  });

  it('T2 PLANNING → READY guards', () => {
    const p = { status: 'PLANNING' as const };
    const r = decide(f(p), 'READY', 'TL');
    expect(r).toMatchObject({ ...ok('READY'), transition: 'T2' });
    expect(r.ok && r.effects.map((e) => e.type)).toEqual(['scheduler.notify']);
    expect(decide(f({ ...p, dependencyStatuses: ['MERGED', 'DONE'] }), 'READY', 'PO').ok).toBe(true);
    expect(decide(f({ ...p, criteriaCount: 0 }), 'READY', 'TL')).toMatchObject(denied('GUARD_FAILED'));
    expect(decide(f({ ...p, dependencyStatuses: ['IN_PROGRESS'] }), 'READY', 'TL').ok).toBe(false);
    expect(decide(f({ ...p, requiredRole: null }), 'READY', 'TL').ok).toBe(false);
    expect(decide(f({ ...p, repository: null }), 'READY', 'TL').ok).toBe(false);
    expect(decide(f({ ...p, repository: { enabled: false } }), 'READY', 'TL').ok).toBe(false);
    expect(decide(f({ ...p, pendingScopeChange: true }), 'READY', 'TL').ok).toBe(false);
    expect(decide(f(p), 'READY', 'PM')).toMatchObject(denied('ACTOR_NOT_PERMITTED'));
    // IN-35: readiness is re-evaluated by the platform, and waits while architecture is undecided (M2 AC 5).
    expect(decide(f(p), 'READY', 'SYS')).toMatchObject({ ...ok('READY'), transition: 'T2' });
    expect(decide(f({ ...p, pendingArchitecture: true }), 'READY', 'PO')).toMatchObject({
      ...denied('GUARD_FAILED'),
      detail: expect.stringContaining('architecture'),
    });
  });

  it('T3 READY → ASSIGNED needs an assignment and an active project', () => {
    expect(decide(f({ status: 'READY', assignedAuthor: 'backend-developer' }), 'ASSIGNED', 'SYS')).toMatchObject({ ...ok('ASSIGNED'), transition: 'T3' });
    expect(decide(f({ status: 'READY' }), 'ASSIGNED', 'SYS')).toMatchObject(denied('GUARD_FAILED')); // IN-14
    expect(decide(f({ status: 'READY', assignedAuthor: 'backend-developer', projectPaused: true }), 'ASSIGNED', 'SYS').ok).toBe(false);
    expect(decide(f({ status: 'READY', assignedAuthor: 'backend-developer' }), 'ASSIGNED', 'PO')).toMatchObject(denied('ACTOR_NOT_PERMITTED'));
  });

  it('T4 ASSIGNED → IN_PROGRESS needs workspace evidence (fails closed until M3)', () => {
    const a = { status: 'ASSIGNED' as const, assignedAuthor: 'backend-developer' };
    expect(decide(f({ ...a, evidence: ev() }), 'IN_PROGRESS', 'SYS')).toMatchObject({ ...ok('IN_PROGRESS'), transition: 'T4' });
    expect(decide(f(a), 'IN_PROGRESS', 'SYS')).toMatchObject(denied('GUARD_FAILED'));
  });

  it('T5 IN_PROGRESS → IMPLEMENTATION_COMPLETE: author only, green tests on head', () => {
    const s = { status: 'IN_PROGRESS' as const, assignedAuthor: 'backend-developer' };
    expect(decide(f({ ...s, evidence: ev() }), 'IMPLEMENTATION_COMPLETE', 'DEV')).toMatchObject({ ...ok('IMPLEMENTATION_COMPLETE'), transition: 'T5' });
    expect(decide(f({ status: 'IN_PROGRESS' }), 'IMPLEMENTATION_COMPLETE', 'DEV')).toMatchObject(denied('GUARD_FAILED')); // IN-13
    expect(decide(f({ ...s, evidence: ev({ testRunsGreenOnHead: false }) }), 'IMPLEMENTATION_COMPLETE', 'DEV').ok).toBe(false);
  });
  it('test_t5_refused_without_green_fresh_run_on_head (M3e): each missing piece of evidence refuses T5', () => {
    const s = { status: 'IN_PROGRESS' as TaskStatus, assignedAuthor: 'backend-developer' };
    const detail = (e: EvidenceFacts | null) => {
      const d = decide(f({ ...s, evidence: e }), 'IMPLEMENTATION_COMPLETE', 'DEV');
      return d.ok ? 'ok' : d.detail;
    };
    expect(detail(null)).toMatch(/evidence/);
    expect(detail(ev({ commitsAhead: 0 }))).toBe('branch has no commit ahead of base');
    expect(detail(ev({ worktreeDirty: true }))).toBe('worktree has uncommitted changes');
    expect(detail(ev({ testRunsGreenOnHead: false }))).toBe('no green test run on the current head SHA');
    expect(detail(ev())).toBe('ok');
    expect(decide(f({ ...s, evidence: ev() }), 'IMPLEMENTATION_COMPLETE', 'SYS')).toMatchObject(denied('ACTOR_NOT_PERMITTED'));
  });

  it('T6 IMPLEMENTATION_COMPLETE → PR_OPEN needs a PR on head', () => {
    const s = { status: 'IMPLEMENTATION_COMPLETE' as const };
    const r = decide(f({ ...s, evidence: ev() }), 'PR_OPEN', 'SYS');
    expect(r).toMatchObject({ ...ok('PR_OPEN'), transition: 'T6' });
    expect(r.ok && r.effects.map((e) => e.type)).toContain('runs.review');
    expect(decide(f({ ...s, evidence: ev({ prExistsOnHead: false }) }), 'PR_OPEN', 'SYS').ok).toBe(false);
  });

  it('T7 PR_OPEN → IN_REVIEW', () => {
    expect(decide(f({ status: 'PR_OPEN', evidence: ev() }), 'IN_REVIEW', 'SYS')).toMatchObject({ ...ok('IN_REVIEW'), transition: 'T7' });
    expect(decide(f({ status: 'PR_OPEN' }), 'IN_REVIEW', 'SYS').ok).toBe(false);
  });

  it('T8 IN_REVIEW → REVIEW_APPROVED: no self-approval, same SHA, no blockers, security not blocking', () => {
    const s = { status: 'IN_REVIEW' as const };
    expect(decide(f({ ...s, evidence: ev() }), 'REVIEW_APPROVED', 'SYS')).toMatchObject({ ...ok('REVIEW_APPROVED'), transition: 'T8' });
    const self = ev({ review: { outcome: 'APPROVED', headSha: SHA, reviewer: 'backend-developer', author: 'backend-developer', blockingFindings: 0, openFindings: 0 } });
    expect(decide(f({ ...s, evidence: self }), 'REVIEW_APPROVED', 'SYS')).toMatchObject(denied('GUARD_FAILED'));
    const stale = ev({ review: { outcome: 'APPROVED', headSha: 'b'.repeat(40), reviewer: 'code-reviewer', author: 'backend-developer', blockingFindings: 0, openFindings: 0 } });
    expect(decide(f({ ...s, evidence: stale }), 'REVIEW_APPROVED', 'SYS').ok).toBe(false);
    const blocking = ev({ review: { outcome: 'APPROVED_WITH_COMMENTS', headSha: SHA, reviewer: 'code-reviewer', author: 'backend-developer', blockingFindings: 1 } });
    expect(decide(f({ ...s, evidence: blocking }), 'REVIEW_APPROVED', 'SYS').ok).toBe(false);
  });

  it('T8 with a security review required (M5c IN-105): only a PASS* at the head with no open CRITICAL/HIGH', () => {
    const s = { status: 'IN_REVIEW' as const };
    const sec = (over: Partial<EvidenceFacts['security']>) => ev({ security: { required: true, verdict: 'PASS', headSha: SHA, blockingFindings: 0, ...over } });
    const why = (e: EvidenceFacts) => JSON.stringify(decide(f({ ...s, evidence: e }), 'REVIEW_APPROVED', 'SYS'));
    expect(decide(f({ ...s, evidence: sec({ verdict: null, headSha: null }) }), 'REVIEW_APPROVED', 'SYS').ok).toBe(false);
    expect(why(sec({ verdict: null, headSha: null }))).toContain('security review pending');
    expect(why(sec({ verdict: 'BLOCK' }))).toContain('security review blocks');
    expect(why(sec({ blockingFindings: 1 }))).toContain('security review blocks');
    expect(why(sec({ headSha: 'b'.repeat(40) }))).toContain('security review pending');
    expect(decide(f({ ...s, evidence: sec({ verdict: 'PASS_WITH_FINDINGS' }) }), 'REVIEW_APPROVED', 'SYS')).toMatchObject(ok('REVIEW_APPROVED'));
    expect(decide(f({ ...s, evidence: sec({}) }), 'REVIEW_APPROVED', 'SYS')).toMatchObject(ok('REVIEW_APPROVED'));
    // Not required: an old BLOCK of another head does not stand in the way; a BLOCK at the head always does.
    const notRequired = (over: Partial<EvidenceFacts['security']>) => ev({ security: { required: false, verdict: 'BLOCK', headSha: SHA, blockingFindings: 0, ...over } });
    expect(decide(f({ ...s, evidence: notRequired({}) }), 'REVIEW_APPROVED', 'SYS').ok).toBe(false);
    expect(decide(f({ ...s, evidence: notRequired({ headSha: 'b'.repeat(40) }) }), 'REVIEW_APPROVED', 'SYS').ok).toBe(true);
  });

  it('T9 on a security BLOCK at the head, even with the code review approved (M5c)', () => {
    const block = ev({ security: { required: true, verdict: 'BLOCK', headSha: SHA, blockingFindings: 1 } });
    expect(decide(f({ status: 'IN_REVIEW', evidence: block }), 'CHANGES_REQUESTED', 'SYS')).toMatchObject(ok('CHANGES_REQUESTED'));
    const pass = ev({ security: { required: true, verdict: 'PASS_WITH_FINDINGS', headSha: SHA, blockingFindings: 1 } });
    expect(decide(f({ status: 'IN_REVIEW', evidence: pass }), 'CHANGES_REQUESTED', 'SYS').ok).toBe(true); // open HIGH ⇒ blocks
    const old = ev({ security: { required: false, verdict: 'BLOCK', headSha: 'b'.repeat(40), blockingFindings: 1 } });
    expect(decide(f({ status: 'IN_REVIEW', evidence: old }), 'CHANGES_REQUESTED', 'SYS').ok).toBe(false);
  });

  it('T8 and T12 refuse while CI is failing on the head (IN-85)', () => {
    const failing = ev({ ciFailingOnHead: true });
    const t8 = decide(f({ status: 'IN_REVIEW', evidence: failing }), 'REVIEW_APPROVED', 'SYS');
    expect(t8).toMatchObject(denied('GUARD_FAILED'));
    expect(JSON.stringify(t8)).toContain('CI checks are failing on the head SHA');
    expect(decide(f({ status: 'REVIEW_APPROVED', evidence: failing }), 'QA_IN_PROGRESS', 'SYS').ok).toBe(false);
    expect(decide(f({ status: 'REVIEW_APPROVED', evidence: ev() }), 'QA_IN_PROGRESS', 'SYS').ok).toBe(true);
  });

  it('T9 IN_REVIEW → CHANGES_REQUESTED increments review_cycles', () => {
    const cr = ev({ review: { outcome: 'CHANGES_REQUESTED', headSha: SHA, reviewer: 'code-reviewer', author: 'backend-developer', blockingFindings: 2, openFindings: 2 } });
    expect(decide(f({ status: 'IN_REVIEW', evidence: cr }), 'CHANGES_REQUESTED', 'SYS')).toMatchObject({ ...ok('CHANGES_REQUESTED'), transition: 'T9', increments: { reviewCycles: 1 } });
    expect(decide(f({ status: 'IN_REVIEW', evidence: ev() }), 'CHANGES_REQUESTED', 'SYS').ok).toBe(false);
  });

  it('T9C: open comments on passing reviews send the task back, at most twice, without counting a review cycle (IN-140)', () => {
    const commented = ev({ review: { outcome: 'APPROVED_WITH_COMMENTS', headSha: SHA, reviewer: 'code-reviewer', author: 'backend-developer', blockingFindings: 0, openFindings: 3 } });
    expect(decide(f({ status: 'IN_REVIEW', evidence: commented }), 'CHANGES_REQUESTED', 'SYS')).toMatchObject({ ...ok('CHANGES_REQUESTED'), transition: 'T9C', increments: { commentRounds: 1 } });
    const t8 = decide(f({ status: 'IN_REVIEW', evidence: commented }), 'REVIEW_APPROVED', 'SYS');
    expect(t8).toMatchObject(denied('GUARD_FAILED'));
    expect(JSON.stringify(t8)).toContain('open review comments to resolve');
    const secComments = ev({ security: { required: true, verdict: 'PASS_WITH_FINDINGS', headSha: SHA, blockingFindings: 0, openFindings: 1 } });
    expect(decide(f({ status: 'IN_REVIEW', evidence: secComments }), 'CHANGES_REQUESTED', 'SYS')).toMatchObject({ transition: 'T9C' });
    // After two rounds the remaining comments go on to QA and the PO's approval.
    expect(decide(f({ status: 'IN_REVIEW', evidence: commented, commentRounds: 2 }), 'CHANGES_REQUESTED', 'SYS').ok).toBe(false);
    expect(decide(f({ status: 'IN_REVIEW', evidence: commented, commentRounds: 2 }), 'REVIEW_APPROVED', 'SYS')).toMatchObject({ ...ok('REVIEW_APPROVED'), transition: 'T8' });
    // A review on another head does not count.
    const old = ev({ review: { outcome: 'APPROVED_WITH_COMMENTS', headSha: 'b'.repeat(40), reviewer: 'code-reviewer', author: 'backend-developer', blockingFindings: 0, openFindings: 3 } });
    expect(decide(f({ status: 'IN_REVIEW', evidence: old }), 'CHANGES_REQUESTED', 'SYS').ok).toBe(false);
  });

  it('T10 IN_REVIEW → REJECTED needs PO confirmation', () => {
    const rej = ev({ review: { outcome: 'REJECTED', headSha: SHA, reviewer: 'code-reviewer', author: 'backend-developer', blockingFindings: 0, openFindings: 0 } });
    expect(decide(f({ status: 'IN_REVIEW', evidence: rej, approval: approved('scope_change') }), 'REJECTED', 'SYS')).toMatchObject({ ...ok('REJECTED'), transition: 'T10' });
    expect(decide(f({ status: 'IN_REVIEW', evidence: rej }), 'REJECTED', 'SYS').ok).toBe(false);
  });

  it('T10 tears the workspace down (doc 11 §3: REJECTED → TEARING_DOWN)', () => {
    const rej = ev({ review: { outcome: 'REJECTED', headSha: SHA, reviewer: 'code-reviewer', author: 'backend-developer', blockingFindings: 0, openFindings: 0 } });
    const d = decide(f({ status: 'IN_REVIEW', evidence: rej, approval: approved('scope_change') }), 'REJECTED', 'SYS');
    expect(d.ok && d.effects).toContainEqual({ type: 'workspace.teardown' });
  });

  it('T11 CHANGES_REQUESTED → IN_PROGRESS, redirected to BLOCKED(ESCALATED) at 3 cycles', () => {
    expect(decide(f({ status: 'CHANGES_REQUESTED', reviewCycles: 2 }), 'IN_PROGRESS', 'SYS')).toMatchObject({ ...ok('IN_PROGRESS'), transition: 'T11' });
    expect(decide(f({ status: 'CHANGES_REQUESTED', reviewCycles: 3 }), 'IN_PROGRESS', 'SYS')).toMatchObject({ ...ok('BLOCKED'), transition: 'T11', blockedReason: 'ESCALATED' });
  });

  it('T12 REVIEW_APPROVED → QA_IN_PROGRESS', () => {
    expect(decide(f({ status: 'REVIEW_APPROVED', evidence: ev() }), 'QA_IN_PROGRESS', 'SYS')).toMatchObject({ ...ok('QA_IN_PROGRESS'), transition: 'T12' });
    expect(decide(f({ status: 'REVIEW_APPROVED' }), 'QA_IN_PROGRESS', 'SYS').ok).toBe(false);
  });

  it('T13 QA_IN_PROGRESS → QA_PASSED needs verified criteria on the same SHA', () => {
    const s = { status: 'QA_IN_PROGRESS' as const };
    expect(decide(f({ ...s, evidence: ev() }), 'QA_PASSED', 'SYS')).toMatchObject({ ...ok('QA_PASSED'), transition: 'T13' });
    expect(decide(f({ ...s, evidence: ev({ qa: { verdict: 'PASSED', headSha: SHA, allCriteriaVerified: false, bugCount: 0 } }) }), 'QA_PASSED', 'SYS').ok).toBe(false);
    expect(decide(f({ ...s, evidence: ev({ qa: { verdict: 'PASSED', headSha: 'c'.repeat(40), allCriteriaVerified: true, bugCount: 0 } }) }), 'QA_PASSED', 'SYS').ok).toBe(false);
  });

  it('T14 QA_IN_PROGRESS → QA_FAILED needs ≥1 bug and increments qa_cycles', () => {
    const failed = ev({ qa: { verdict: 'FAILED', headSha: SHA, allCriteriaVerified: false, bugCount: 1 } });
    expect(decide(f({ status: 'QA_IN_PROGRESS', evidence: failed }), 'QA_FAILED', 'SYS')).toMatchObject({ ...ok('QA_FAILED'), transition: 'T14', increments: { qaCycles: 1 } });
    expect(decide(f({ status: 'QA_IN_PROGRESS', evidence: ev({ qa: { verdict: 'FAILED', headSha: SHA, allCriteriaVerified: false, bugCount: 0 } }) }), 'QA_FAILED', 'SYS').ok).toBe(false);
  });

  it('T15 QA_FAILED → IN_PROGRESS, redirected to BLOCKED(ESCALATED) at 3 cycles', () => {
    expect(decide(f({ status: 'QA_FAILED', qaCycles: 1 }), 'IN_PROGRESS', 'SYS')).toMatchObject({ ...ok('IN_PROGRESS'), transition: 'T15' });
    expect(decide(f({ status: 'QA_FAILED', qaCycles: 3 }), 'IN_PROGRESS', 'SYS')).toMatchObject({ ...ok('BLOCKED'), blockedReason: 'ESCALATED' });
  });

  it('T16 QA_PASSED → AWAITING_HUMAN_APPROVAL needs a pending merge approval', () => {
    const pending = { kind: 'merge', status: 'pending' as const, decidedByHuman: false };
    expect(decide(f({ status: 'QA_PASSED', approval: pending }), 'AWAITING_HUMAN_APPROVAL', 'SYS')).toMatchObject({ ...ok('AWAITING_HUMAN_APPROVAL'), transition: 'T16' });
    expect(decide(f({ status: 'QA_PASSED' }), 'AWAITING_HUMAN_APPROVAL', 'SYS').ok).toBe(false);
  });

  it('T17 AWAITING_HUMAN_APPROVAL → MERGED: human approval bound to the merged SHA', () => {
    const s = { status: 'AWAITING_HUMAN_APPROVAL' as const };
    expect(decide(f({ ...s, evidence: ev() }), 'MERGED', 'SYS')).toMatchObject({ ...ok('MERGED'), transition: 'T17' });
    expect(decide(f({ ...s, evidence: ev({ merge: { mergedSha: SHA, approvalBoundSha: 'd'.repeat(40), approvedByHuman: true } }) }), 'MERGED', 'SYS').ok).toBe(false);
    expect(decide(f({ ...s, evidence: ev({ merge: { mergedSha: SHA, approvalBoundSha: SHA, approvedByHuman: false } }) }), 'MERGED', 'SYS').ok).toBe(false);
    expect(decide(f(s), 'MERGED', 'SYS').ok).toBe(false);
    expect(decide(f({ ...s, evidence: ev() }), 'MERGED', 'PO')).toMatchObject(denied('ACTOR_NOT_PERMITTED'));
    // Invariant 2 (property-test counterexample): the review and QA must be on the merged SHA too.
    expect(decide(f({ ...s, evidence: ev({ review: null, qa: null }) }), 'MERGED', 'SYS')).toMatchObject(denied('GUARD_FAILED'));
    const otherSha = 'f'.repeat(40);
    expect(decide(f({ ...s, evidence: ev({ qa: { verdict: 'PASSED', headSha: otherSha, allCriteriaVerified: true, bugCount: 0 } }) }), 'MERGED', 'SYS').ok).toBe(false);
    expect(decide(f({ ...s, evidence: ev({ review: { outcome: 'APPROVED', headSha: otherSha, reviewer: 'code-reviewer', author: 'backend-developer', blockingFindings: 0 } }) }), 'MERGED', 'SYS').ok).toBe(false);
  });

  it('T18 AWAITING_HUMAN_APPROVAL → CHANGES_REQUESTED when the PO rejects', () => {
    const rejected = { kind: 'merge', status: 'rejected' as const, decidedByHuman: true };
    expect(decide(f({ status: 'AWAITING_HUMAN_APPROVAL', approval: rejected }), 'CHANGES_REQUESTED', 'PO')).toMatchObject({ ...ok('CHANGES_REQUESTED'), transition: 'T18' });
    expect(decide(f({ status: 'AWAITING_HUMAN_APPROVAL' }), 'CHANGES_REQUESTED', 'PO').ok).toBe(false);
  });

  it('T18M AWAITING_HUMAN_APPROVAL → CHANGES_REQUESTED by the platform, with a reason (IN-149 merge conflicts)', () => {
    expect(decide(f({ status: 'AWAITING_HUMAN_APPROVAL' }), 'CHANGES_REQUESTED', 'SYS', 'conflicts with main')).toMatchObject({ ...ok('CHANGES_REQUESTED'), transition: 'T18M' });
    expect(decide(f({ status: 'AWAITING_HUMAN_APPROVAL' }), 'CHANGES_REQUESTED', 'SYS').ok).toBe(false);
  });

  it('T19 MERGED → DONE needs the merged pull request, not the torn-down workspace (M5d)', () => {
    // T17 tears the write workspace down, so the workspace evidence is gone by T19.
    const r = decide(f({ status: 'MERGED', mergedPullRequest: true, evidence: null }), 'DONE', 'SYS');
    expect(r).toMatchObject({ ...ok('DONE'), transition: 'T19' });
    expect(decide(f({ status: 'MERGED', mergedPullRequest: false, evidence: ev() }), 'DONE', 'SYS')).toMatchObject(denied('GUARD_FAILED'));
    expect(r.ok && r.effects.map((e) => e.type)).toContain('dependents.reevaluate');
  });

  it('T20 new head SHA sends reviewed/QA states back to IN_REVIEW', () => {
    const moved = ev({ headSha: 'e'.repeat(40) });
    for (const status of ['REVIEW_APPROVED', 'QA_IN_PROGRESS', 'QA_FAILED', 'QA_PASSED', 'AWAITING_HUMAN_APPROVAL'] as const) {
      expect(decide(f({ status, evidence: moved }), 'IN_REVIEW', 'SYS')).toMatchObject({ ...ok('IN_REVIEW'), transition: 'T20' });
    }
    expect(decide(f({ status: 'QA_PASSED', evidence: ev() }), 'IN_REVIEW', 'SYS').ok).toBe(false); // head unchanged
  });

  it('T21 any non-terminal → BLOCKED needs a reason and records the prior state', () => {
    const r = decide(f({ status: 'IN_PROGRESS' }), 'BLOCKED', 'PM', 'waiting on API key');
    expect(r).toMatchObject({ ...ok('BLOCKED'), transition: 'T21' });
    expect(r.ok && r.effects.map((e) => e.type)).toEqual(['runs.pause', 'notify.po', 'notify.pm']);
    expect(decide(f({ status: 'IN_PROGRESS' }), 'BLOCKED', 'PM')).toMatchObject(denied('GUARD_FAILED'));
    expect(decide(f({ status: 'IN_PROGRESS' }), 'BLOCKED', null, 'x')).toMatchObject(denied('ACTOR_NOT_PERMITTED'));
    expect(decide(f({ status: 'DONE' }), 'BLOCKED', 'PO', 'x')).toMatchObject(denied('INVALID_TRANSITION'));
    expect(decide(f({ status: 'BLOCKED', statusBeforeBlock: 'READY', blockedReason: 'x' }), 'BLOCKED', 'PO', 'x')).toMatchObject(denied('INVALID_TRANSITION'));
  });

  it('T22 BLOCKED → status_before_block', () => {
    const b = { status: 'BLOCKED' as const, statusBeforeBlock: 'IN_PROGRESS' as const, blockedReason: 'waiting' };
    expect(decide(f(b), 'IN_PROGRESS', 'PM')).toMatchObject({ ...ok('IN_PROGRESS'), transition: 'T22' });
    expect(decide(f(b), 'READY', 'PM')).toMatchObject(denied('INVALID_TRANSITION')); // only back to the stored state
    const esc = { ...b, blockedReason: 'ESCALATED' };
    expect(decide(f(esc), 'IN_PROGRESS', 'PM')).toMatchObject(denied('ACTOR_NOT_PERMITTED'));
    expect(decide(f(esc), 'IN_PROGRESS', 'PO')).toMatchObject(denied('GUARD_FAILED'));
    expect(decide(f({ ...esc, approval: approved('resume_escalated') }), 'IN_PROGRESS', 'PO').ok).toBe(true);
  });

  it('T22D the PO sends a task blocked after its PR back to the developer with a note (IN-159)', () => {
    const qa = { status: 'BLOCKED' as const, statusBeforeBlock: 'QA_IN_PROGRESS' as const, blockedReason: 'QA run FAILED: QA_NEEDS_DECISION' };
    const r = decide(f(qa), 'CHANGES_REQUESTED', 'PO', 'add a subprocess test for AC-3');
    expect(r).toMatchObject({ ...ok('CHANGES_REQUESTED'), transition: 'T22D' });
    expect(r.ok && r.effects.map((e) => e.type)).toEqual(['workflow.changes_requested']);
    expect(decide(f(qa), 'CHANGES_REQUESTED', 'PO')).toMatchObject(denied('GUARD_FAILED')); // the note is what the developer acts on
    expect(decide(f(qa), 'CHANGES_REQUESTED', 'PM', 'x')).toMatchObject(denied('ACTOR_NOT_PERMITTED'));
    for (const before of ['PR_OPEN', 'IN_REVIEW', 'REVIEW_APPROVED', 'QA_FAILED', 'QA_PASSED', 'AWAITING_HUMAN_APPROVAL'] as const) {
      expect(decide(f({ ...qa, statusBeforeBlock: before }), 'CHANGES_REQUESTED', 'PO', 'x').ok, before).toBe(true);
    }
    // Before a PR there is nothing to change; an escalation or a budget stop is lifted only through its own route.
    expect(decide(f({ ...qa, statusBeforeBlock: 'IN_PROGRESS' }), 'CHANGES_REQUESTED', 'PO', 'x')).toMatchObject(denied('GUARD_FAILED'));
    expect(decide(f({ ...qa, blockedReason: 'ESCALATED' }), 'CHANGES_REQUESTED', 'PO', 'x')).toMatchObject(denied('GUARD_FAILED'));
    expect(decide(f({ ...qa, blockedReason: 'BUDGET_EXCEEDED' }), 'CHANGES_REQUESTED', 'PO', 'x')).toMatchObject(denied('GUARD_FAILED'));
  });

  it('a BUDGET_EXCEEDED block is lifted by the PO only (M7c, TH10)', () => {
    const b = { status: 'BLOCKED' as const, statusBeforeBlock: 'IN_PROGRESS' as const, blockedReason: 'BUDGET_EXCEEDED' };
    expect(decide(f(b), 'IN_PROGRESS', 'PM')).toMatchObject(denied('ACTOR_NOT_PERMITTED'));
    expect(decide(f(b), 'IN_PROGRESS', 'PO')).toMatchObject({ ...ok('IN_PROGRESS'), transition: 'T22' });
  });

  it('T22 re-checks READY entry guards when unblocking to READY (Review Focus 4)', () => {
    expect(decide(f({ status: 'BLOCKED', statusBeforeBlock: 'READY', blockedReason: 'waiting', dependencyStatuses: ['IN_PROGRESS'] }), 'READY', 'PM'))
      .toMatchObject(denied('GUARD_FAILED'));
    expect(decide(f({ status: 'BLOCKED', statusBeforeBlock: 'READY', blockedReason: 'waiting' }), 'READY', 'PM').ok).toBe(true);
  });

  it('T22 cannot restore an evidence-gated state without its evidence (property-test counterexample)', () => {
    const blocked = (statusBeforeBlock: TaskStatus) => ({ status: 'BLOCKED' as const, statusBeforeBlock, blockedReason: 'waiting', assignedAuthor: 'backend-developer' });
    for (const s of ['IMPLEMENTATION_COMPLETE', 'PR_OPEN', 'REVIEW_APPROVED', 'QA_PASSED', 'MERGED'] as const) {
      expect(decide(f(blocked(s)), s, 'PO'), s).toMatchObject(denied('GUARD_FAILED'));
      expect(decide(f({ ...blocked(s), evidence: ev() }), s, 'PO').ok, s).toBe(true);
    }
    const selfReviewed = ev({ review: { outcome: 'APPROVED', headSha: SHA, reviewer: 'backend-developer', author: 'backend-developer', blockingFindings: 0, openFindings: 0 } });
    expect(decide(f({ ...blocked('REVIEW_APPROVED'), evidence: selfReviewed }), 'REVIEW_APPROVED', 'PO').ok).toBe(false);
  });

  it('T23 any non-terminal → CANCELLED: PO, or PM with approval', () => {
    expect(decide(f({ status: 'READY' }), 'CANCELLED', 'PO')).toMatchObject({ ...ok('CANCELLED'), transition: 'T23' });
    expect(decide(f({ status: 'READY' }), 'CANCELLED', 'PM')).toMatchObject(denied('GUARD_FAILED'));
    expect(decide(f({ status: 'READY', approval: approved('scope_change') }), 'CANCELLED', 'PM').ok).toBe(true);
    expect(decide(f({ status: 'READY' }), 'CANCELLED', 'TL')).toMatchObject(denied('ACTOR_NOT_PERMITTED'));
    expect(decide(f({ status: 'DONE' }), 'CANCELLED', 'PO')).toMatchObject(denied('INVALID_TRANSITION'));
  });

  it('T24 active → FAILED only after a human chose "fail"', () => {
    // T24 = the PO declined to resume the escalation (a rejected resume_escalated approval).
    expect(decide(f({ status: 'IN_REVIEW', approval: { ...approved('resume_escalated'), status: 'rejected' } }), 'FAILED', 'SYS')).toMatchObject({ ...ok('FAILED'), transition: 'T24' });
    expect(decide(f({ status: 'IN_REVIEW' }), 'FAILED', 'SYS').ok).toBe(false);
    expect(decide(f({ status: 'READY', approval: { ...approved('resume_escalated'), status: 'rejected' } }), 'FAILED', 'SYS')).toMatchObject(denied('INVALID_TRANSITION'));
  });

  it('REOPEN FAILED → READY: PO with approval, READY guards re-checked', () => {
    expect(decide(f({ status: 'FAILED', approval: approved('resume_escalated') }), 'READY', 'PO')).toMatchObject({ ...ok('READY'), transition: 'REOPEN' });
    expect(decide(f({ status: 'FAILED' }), 'READY', 'PO').ok).toBe(false);
    expect(decide(f({ status: 'FAILED', approval: approved('resume_escalated'), criteriaCount: 0 }), 'READY', 'PO').ok).toBe(false);
    expect(decide(f({ status: 'FAILED', approval: approved('resume_escalated') }), 'READY', 'SYS')).toMatchObject(denied('ACTOR_NOT_PERMITTED'));
  });
});

describe('decide — global rules', () => {
  it('terminal states are absorbing', () => {
    expect([...TERMINAL].sort()).toEqual(['CANCELLED', 'DONE', 'REJECTED']);
    for (const status of TERMINAL) {
      expect(decide(f({ status }), 'IN_PROGRESS', 'PO').ok).toBe(false);
      expect(decide(f({ status }), 'CANCELLED', 'PO')).toMatchObject(denied('INVALID_TRANSITION'));
    }
  });

  it('no human path straight to MERGED (Review Focus 5)', () => {
    expect(decide(f({ status: 'READY' }), 'MERGED', 'PO')).toMatchObject(denied('INVALID_TRANSITION'));
  });

  it('epics and stories only block, unblock and cancel', () => {
    expect(decide(f({ kind: 'story' }), 'PLANNING', 'PM')).toMatchObject(denied('INVALID_TRANSITION'));
    expect(decide(f({ kind: 'epic', status: 'CREATED' }), 'CANCELLED', 'PO').ok).toBe(true);
    expect(decide(f({ kind: 'story' }), 'BLOCKED', 'PM', 'x').ok).toBe(true);
  });

  describe('approvals are bound to their purpose (final review, Important 1)', () => {
    const rej = ev({ review: { outcome: 'REJECTED', headSha: 'a'.repeat(40), reviewer: 'code-reviewer', author: 'backend-developer', blockingFindings: 0, openFindings: 0 } });
    it('T10 needs an approved scope_change', () => {
      expect(decide(f({ status: 'IN_REVIEW', evidence: rej, approval: approved('merge') }), 'REJECTED', 'SYS')).toMatchObject(denied('GUARD_FAILED'));
    });
    it('T23 by the PM needs an approved scope_change', () => {
      expect(decide(f({ status: 'READY', approval: approved('resume_escalated') }), 'CANCELLED', 'PM')).toMatchObject(denied('GUARD_FAILED'));
    });
    it('T24 needs the PO to have declined resuming, not an approval to resume', () => {
      expect(decide(f({ status: 'IN_REVIEW', approval: approved('resume_escalated') }), 'FAILED', 'SYS')).toMatchObject(denied('GUARD_FAILED'));
      expect(decide(f({ status: 'IN_REVIEW', approval: { ...approved('scope_change'), status: 'rejected' } }), 'FAILED', 'SYS')).toMatchObject(denied('GUARD_FAILED'));
    });
    it('REOPEN needs an approved resume_escalated', () => {
      expect(decide(f({ status: 'FAILED', approval: approved('scope_change') }), 'READY', 'PO')).toMatchObject(denied('GUARD_FAILED'));
    });
  });

  it('resuming an ESCALATED block resets the counter that escalated it (final review, Important 6)', () => {
    const review = decide(
      f({ status: 'BLOCKED', statusBeforeBlock: 'CHANGES_REQUESTED', blockedReason: 'ESCALATED', reviewCycles: 3, approval: approved('resume_escalated') }),
      'CHANGES_REQUESTED', 'PO',
    );
    expect(review).toMatchObject({ ok: true, transition: 'T22', resetCounters: ['reviewCycles'] });
    const qa = decide(
      f({ status: 'BLOCKED', statusBeforeBlock: 'QA_FAILED', blockedReason: 'ESCALATED', qaCycles: 3, approval: approved('resume_escalated') }),
      'QA_FAILED', 'PO',
    );
    expect(qa).toMatchObject({ ok: true, resetCounters: ['qaCycles'] });
    // An ordinary unblock keeps the counters.
    const plain = decide(f({ status: 'BLOCKED', statusBeforeBlock: 'PLANNING', blockedReason: 'waiting', reviewCycles: 2 }), 'PLANNING', 'PM');
    expect(plain.ok && plain.resetCounters).toBeFalsy();
  });
});
