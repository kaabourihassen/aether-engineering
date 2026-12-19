import type { ProjectPlan, TaskBreakdown } from '@aether/contracts';

/** IN-30: requirement ids are `REQ-<n>`; returns the distinct ids in order of first appearance. */
export function extractRequirementRefs(bodyMd: string): string[] {
  return [...new Set(bodyMd.match(/(?<![\w-])REQ-\d+\b/g) ?? [])];
}

/** Reports every duplicate ref of `refs`, once each. */
function duplicates(refs: string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const r of refs) (seen.has(r) ? dup : seen).add(r);
  return [...dup].map((r) => `duplicate ref "${r}"`);
}

/** The first cycle in a dependency graph, as `a → b → a`, or undefined. Unknown nodes are ignored (reported elsewhere). */
export function findCycle(deps: Map<string, string[]>): string[] | undefined {
  const state = new Map<string, 'visiting' | 'done'>();
  const path: string[] = [];
  const visit = (node: string): string[] | undefined => {
    if (state.get(node) === 'done') return undefined;
    if (state.get(node) === 'visiting') return [...path.slice(path.indexOf(node)), node];
    state.set(node, 'visiting');
    path.push(node);
    for (const next of deps.get(node) ?? []) {
      if (!deps.has(next)) continue;
      const cycle = visit(next);
      if (cycle) return cycle;
    }
    path.pop();
    state.set(node, 'done');
    return undefined;
  };
  for (const node of deps.keys()) {
    const cycle = visit(node);
    if (cycle) return cycle;
  }
  return undefined;
}

function dependencyErrors(kind: 'story' | 'task', items: { ref: string; dependsOn: string[] }[]): string[] {
  const errors: string[] = [];
  const known = new Set(items.map((i) => i.ref));
  for (const i of items) for (const d of i.dependsOn) if (!known.has(d)) errors.push(`${kind} ${i.ref} depends on unknown ${kind} "${d}"`);
  const cycle = findCycle(new Map(items.map((i) => [i.ref, i.dependsOn])));
  if (cycle) errors.push(`dependency cycle: ${cycle.join(' → ')}`);
  return errors;
}

/** IN-33: the semantic checks a schema-valid plan must pass before it reaches the approval centre. [] = valid. */
export function validateProjectPlan(plan: ProjectPlan, requirementRefs: string[]): string[] {
  const stories = plan.epics.flatMap((e) => e.stories);
  const storyRefs = new Set(stories.map((s) => s.ref));
  const errors = duplicates([...plan.epics.map((e) => e.ref), ...stories.map((s) => s.ref)]);
  for (const e of plan.epics) if (!e.title.trim()) errors.push(`epic ${e.ref} has no title`);
  for (const s of stories) {
    if (!s.title.trim()) errors.push(`story ${s.ref} has no title`);
    if (s.acceptanceCriteria.length === 0) errors.push(`story ${s.ref} has no acceptance criteria`);
    // Review I1: what task creation refuses (tasks.service validate) must fail here, before the PO can approve.
    if (s.acceptanceCriteria.some((c) => !c.ref.trim() || !c.text.trim())) errors.push(`story ${s.ref} has a blank acceptance criterion`);
    for (const ref of duplicateValues(s.acceptanceCriteria.map((c) => c.ref))) errors.push(`story ${s.ref} repeats criterion ref "${ref}"`);
  }
  errors.push(...dependencyErrors('story', stories));

  const known = new Set(requirementRefs);
  const traced = new Set<string>();
  for (const t of plan.traceability) {
    if (!known.has(t.requirementRef)) {
      errors.push(`traceability names unknown requirement "${t.requirementRef}"`);
      continue;
    }
    for (const ref of t.storyRefs) {
      if (storyRefs.has(ref)) traced.add(t.requirementRef);
      else errors.push(`traceability for ${t.requirementRef} names unknown story "${ref}"`);
    }
  }
  for (const r of requirementRefs) if (!traced.has(r)) errors.push(`requirement ${r} is not traced to any story`);
  return errors;
}

/** IN-33: the checks a schema-valid task breakdown for `storyId` must pass before tasks are created. [] = valid. */
export function validateTaskBreakdown(breakdown: TaskBreakdown, storyId: string): string[] {
  const errors: string[] = [];
  if (breakdown.storyId !== storyId) errors.push(`storyId is not the run's story ${storyId}`);
  if (breakdown.tasks.length === 0) errors.push('the breakdown has no tasks');
  errors.push(...duplicates(breakdown.tasks.map((t) => t.ref)));
  for (const t of breakdown.tasks) {
    if (!t.title.trim()) errors.push(`task ${t.ref} has no title`);
    if (t.acceptanceCriteria.length === 0) errors.push(`task ${t.ref} has no acceptance criteria`);
    if (t.acceptanceCriteria.some((c) => !c.trim())) errors.push(`task ${t.ref} has a blank acceptance criterion`);
  }
  errors.push(...dependencyErrors('task', breakdown.tasks));
  return errors;
}

function duplicateValues(values: string[]): string[] {
  const seen = new Set<string>();
  return [...new Set(values.filter((v) => seen.size === seen.add(v).size))];
}
