import type { ProjectPlan, TaskBreakdown } from '@aether/contracts';
import { extractRequirementRefs, validateProjectPlan, validateTaskBreakdown } from '../../src/planning/plan-validator.js';

const story = (ref: string, dependsOn: string[] = [], criteria = 1) => ({
  ref, title: `Story ${ref}`, userStory: 'As a user…', priority: 'P1' as const, dependsOn,
  acceptanceCriteria: Array.from({ length: criteria }, (_, i) => ({ ref: `AC${i + 1}`, text: 'works' })),
});
const plan = (over: Partial<ProjectPlan> = {}): ProjectPlan => ({
  summary: 's',
  epics: [{ ref: 'E1', title: 'E', description: 'd', priority: 'P1', stories: [story('S1'), story('S2', ['S1'])] }],
  milestones: [],
  traceability: [{ requirementRef: 'REQ-1', storyRefs: ['S1'] }, { requirementRef: 'REQ-2', storyRefs: ['S2'] }],
  openQuestions: [], proposedScopeChanges: [], risks: [],
  ...over,
});
const REFS = ['REQ-1', 'REQ-2'];

describe('extractRequirementRefs (IN-30)', () => {
  it('returns the distinct REQ ids in order of first appearance', () => {
    expect(extractRequirementRefs('REQ-2 then REQ-1, again REQ-2; not XREQ-3 or REQ-x')).toEqual(['REQ-2', 'REQ-1']);
  });
});

describe('validateProjectPlan (IN-33)', () => {
  it('accepts a plan that traces every requirement to an existing story', () => {
    expect(validateProjectPlan(plan(), REFS)).toEqual([]);
  });
  it('rejects a requirement with no trace', () => {
    expect(validateProjectPlan(plan(), [...REFS, 'REQ-3'])).toContain('requirement REQ-3 is not traced to any story');
  });
  it('rejects an unknown requirement id', () => {
    const p = plan({ traceability: [...plan().traceability, { requirementRef: 'REQ-99', storyRefs: ['S1'] }] });
    expect(validateProjectPlan(p, REFS)).toContain('traceability names unknown requirement "REQ-99"');
  });
  it('rejects a trace to a story that does not exist (and does not count it as a trace)', () => {
    const p = plan({ traceability: [{ requirementRef: 'REQ-1', storyRefs: ['S9'] }, { requirementRef: 'REQ-2', storyRefs: ['S2'] }] });
    expect(validateProjectPlan(p, REFS)).toEqual(['traceability for REQ-1 names unknown story "S9"', 'requirement REQ-1 is not traced to any story']);
  });
  it('rejects duplicate refs across epics and stories', () => {
    const p = plan({ epics: [{ ...plan().epics[0]!, stories: [story('S1'), story('S1')] }] });
    expect(validateProjectPlan(p, ['REQ-1'])).toContain('duplicate ref "S1"');
    const q = plan({ epics: [plan().epics[0]!, { ...plan().epics[0]!, stories: [] }] });
    expect(validateProjectPlan(q, REFS)).toContain('duplicate ref "E1"');
  });
  it('rejects a story without acceptance criteria', () => {
    const p = plan({ epics: [{ ...plan().epics[0]!, stories: [story('S1'), story('S2', ['S1'], 0)] }] });
    expect(validateProjectPlan(p, REFS)).toContain('story S2 has no acceptance criteria');
  });
  it('rejects what task creation would refuse: blank titles, blank or repeated criteria (review I1)', () => {
    const s1 = { ...story('S1'), title: ' ', acceptanceCriteria: [{ ref: 'AC1', text: 'works' }, { ref: 'AC1', text: '  ' }] };
    const p = plan({ epics: [{ ...plan().epics[0]!, title: '', stories: [s1, story('S2', ['S1'])] }] });
    expect(validateProjectPlan(p, REFS)).toEqual(
      expect.arrayContaining(['epic E1 has no title', 'story S1 has no title', 'story S1 has a blank acceptance criterion', 'story S1 repeats criterion ref "AC1"']),
    );
  });
  it('rejects a dependency on an unknown story', () => {
    const p = plan({ epics: [{ ...plan().epics[0]!, stories: [story('S1'), story('S2', ['S9'])] }] });
    expect(validateProjectPlan(p, REFS)).toContain('story S2 depends on unknown story "S9"');
  });
  it('rejects a dependency cycle and names it', () => {
    const p = plan({ epics: [{ ...plan().epics[0]!, stories: [story('S1', ['S2']), story('S2', ['S1'])] }] });
    expect(validateProjectPlan(p, REFS)).toContain('dependency cycle: S1 → S2 → S1');
  });
});

describe('validateTaskBreakdown (IN-33)', () => {
  const STORY = '00000000-0000-4000-8000-000000000001';
  const task = (ref: string, dependsOn: string[] = [], criteria = ['works']) => ({
    ref, title: ref, type: 'feature' as const, requiredRole: 'backend' as const, objective: 'o', acceptanceCriteria: criteria,
    likelyPaths: [], contractRefs: [], testExpectations: [], dependsOn, estimatedSize: 'S' as const,
  });
  const b = (tasks = [task('T1'), task('T2', ['T1'])], storyId = STORY): TaskBreakdown => ({ storyId, tasks });

  it('accepts a valid breakdown', () => expect(validateTaskBreakdown(b(), STORY)).toEqual([]));
  it('rejects a breakdown for another story', () =>
    expect(validateTaskBreakdown(b(undefined, '00000000-0000-4000-8000-000000000002'), STORY)).toContain(`storyId is not the run's story ${STORY}`));
  it('rejects an empty breakdown', () => expect(validateTaskBreakdown(b([]), STORY)).toContain('the breakdown has no tasks'));
  it('rejects duplicate refs', () => expect(validateTaskBreakdown(b([task('T1'), task('T1')]), STORY)).toContain('duplicate ref "T1"'));
  it('rejects a task without criteria', () => expect(validateTaskBreakdown(b([task('T1', [], [])]), STORY)).toContain('task T1 has no acceptance criteria'));
  it('rejects blank titles and blank criteria (review I1)', () => {
    const errors = validateTaskBreakdown(b([{ ...task('T1', [], ['works', ' ']), title: '' }]), STORY);
    expect(errors).toEqual(expect.arrayContaining(['task T1 has no title', 'task T1 has a blank acceptance criterion']));
  });
  it('rejects unknown deps and cycles', () => {
    expect(validateTaskBreakdown(b([task('T1', ['T7'])]), STORY)).toContain('task T1 depends on unknown task "T7"');
    expect(validateTaskBreakdown(b([task('T1', ['T2']), task('T2', ['T1'])]), STORY)).toContain('dependency cycle: T1 → T2 → T1');
  });
});
