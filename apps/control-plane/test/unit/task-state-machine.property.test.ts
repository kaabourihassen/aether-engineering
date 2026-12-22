/**
 * Property tests for the invariants of doc 12 §3, over ≥10,000 random transition sequences (M2 acceptance criterion 2).
 */
import * as fc from 'fast-check';
import type { TaskStatus } from '../../src/database/schema.js';
import { decide, type TaskFacts, TERMINAL } from '../../src/workflow/task-state-machine.js';
import { TASK_STATUSES } from '../../src/database/schema.js';
import { arbCommand, arbFacts, type Command, initialState, type LogEntry, type ModelState, step } from './support/task-model.js';

const RUNS = 10_000;
const TIMEOUT = 120_000;
const reached = new Map<TaskStatus, number>();

function run(worlds: ReturnType<typeof arbFacts>) {
  return fc.array(fc.tuple(worlds, arbCommand()), { minLength: 1, maxLength: 60, size: 'max' });
}

function simulate(steps: Array<[TaskFacts, (s: ModelState) => Command]>) {
  const state = initialState();
  const log: LogEntry[] = [];
  for (const [world, choose] of steps) {
    const from = { ...state };
    const command = choose(state);
    const { facts, decision } = step(state, world, command);
    if (TERMINAL.has(from.status)) expect(decision.ok, `terminal ${from.status} must be absorbing`).toBe(false);
    if (decision.ok) {
      log.push({ from, command, facts, decision });
      reached.set(decision.to, (reached.get(decision.to) ?? 0) + 1);
    }
  }
  return { state, log };
}

describe('task state machine invariants (doc 12 §3)', () => {
  it(`holds every invariant over ${RUNS} random sequences`, async () => {
    await fc.assert(
      fc.property(run(arbFacts()), (steps) => {
        const { log } = simulate(steps);
        for (const { from, command, facts, decision } of log) {
          const e = facts.evidence;
          // 1. No self-approval.
          if (decision.to === 'REVIEW_APPROVED') expect(e?.review?.reviewer).not.toBe(e?.review?.author);
          // 2. SHA consistency at MERGED: merged = approval-bound = review = QA SHA.
          if (decision.to === 'MERGED') {
            const shas = [e?.merge?.mergedSha, e?.merge?.approvalBoundSha, e?.review?.headSha, e?.qa?.headSha];
            expect(shas.every((s) => s !== undefined && s === shas[0]), `SHAs at MERGED: ${shas.join(',')}`).toBe(true);
            // 3. Human gate.
            expect(e?.merge?.approvedByHuman).toBe(true);
          }
          // 4. Evidence.
          if (decision.to === 'IMPLEMENTATION_COMPLETE') expect([e?.testRunsGreenOnHead, (e?.commitsAhead ?? 0) >= 1, e?.worktreeDirty]).toEqual([true, true, false]);
          if (decision.to === 'QA_PASSED') expect(e?.qa?.allCriteriaVerified).toBe(true);
          // 5. Single author: only the assigned author (DEV) completes implementation.
          if (decision.transition === 'T5') expect(command.actor).toBe('DEV');
          // 7. Cycle bound: rework never starts with an exhausted counter.
          if (decision.transition === 'T11' && decision.to === 'IN_PROGRESS') expect(from.reviewCycles).toBeLessThan(3);
          if (decision.transition === 'T15' && decision.to === 'IN_PROGRESS') expect(from.qaCycles).toBeLessThan(3);
        }
      }),
      { numRuns: RUNS },
    );
    // The properties are not vacuous: the random walks reach the evidence-gated end of the machine.
    for (const status of ['IMPLEMENTATION_COMPLETE', 'REVIEW_APPROVED', 'QA_PASSED', 'MERGED', 'DONE', 'BLOCKED', 'CANCELLED'] as const) {
      expect(reached.get(status) ?? 0, `${status} reached; walks reached ${JSON.stringify(Object.fromEntries(reached))}`).toBeGreaterThan(0);
    }
  }, TIMEOUT);

  it(`8. with no evidence source (M2), no sequence reaches IMPLEMENTATION_COMPLETE (${RUNS} runs)`, async () => {
    await fc.assert(
      fc.property(run(arbFacts({ evidence: 'none' })), (steps) => {
        const { log } = simulate(steps);
        expect(log.some((l) => l.decision.to === 'IMPLEMENTATION_COMPLETE')).toBe(false);
      }),
      { numRuns: RUNS },
    );
  }, TIMEOUT);

  it('6. terminal states stay terminal for every target and actor', async () => {
    await fc.assert(
      fc.property(arbFacts(), fc.constantFrom(...TERMINAL), (world, status) => {
        for (const to of ['CANCELLED', 'BLOCKED', 'READY', 'IN_PROGRESS', 'MERGED'] as const) {
          for (const actor of ['PO', 'PM', 'SYS'] as const) {
            expect(decide({ ...world, task: { ...world.task, status } }, to, actor, 'x').ok).toBe(false);
          }
        }
      }),
      { numRuns: 1_000 },
    );
  });

  it('M5 AC 7: from any status, for any actor, MERGED needs a human approval bound to the merged SHA (10,000 runs)', async () => {
    const actors = ['PO', 'PM', 'TL', 'DEV', 'REV', 'QA', 'SEC', 'SYS', null] as const;
    let merged = 0;
    await fc.assert(
      fc.property(arbFacts(), fc.constantFrom(...TASK_STATUSES), fc.constantFrom(...actors), fc.boolean(), (world, status, actor, aligned) => {
        const facts: TaskFacts = { ...world, task: { ...world.task, status } };
        const e = facts.evidence;
        if (aligned && e?.merge && e.review && e.qa) {
          // Make the SHAs agree, so the human gate alone decides (otherwise most draws fail on the SHAs).
          const sha = e.merge.mergedSha;
          facts.evidence = { ...e, merge: { ...e.merge, approvalBoundSha: sha }, review: { ...e.review, headSha: sha }, qa: { ...e.qa, headSha: sha } };
        }
        const d = decide(facts, 'MERGED', actor, 'x');
        const m = facts.evidence?.merge;
        const allowed = status === 'AWAITING_HUMAN_APPROVAL' && actor === 'SYS' && m?.approvedByHuman === true && m.mergedSha === m.approvalBoundSha
          && facts.evidence?.review?.headSha === m.mergedSha && facts.evidence?.qa?.headSha === m.mergedSha;
        expect(d.ok, JSON.stringify({ status, actor, merge: m })).toBe(allowed);
        if (d.ok) {
          expect(d.transition).toBe('T17');
          merged += 1;
        }
      }),
      { numRuns: RUNS },
    );
    expect(merged, 'the property is not vacuous: some draws reach MERGED').toBeGreaterThan(0);
  }, TIMEOUT);
});
