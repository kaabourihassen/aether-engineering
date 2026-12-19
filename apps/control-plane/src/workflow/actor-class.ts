import type { Actor } from '../audit/audit-hash.js';

/** Actor classes of the task state machine (doc 12 §2). */
export type ActorClass = 'PO' | 'PM' | 'TL' | 'DEV' | 'REV' | 'QA' | 'SEC' | 'SYS';

const AGENT_CLASSES: Record<string, ActorClass> = {
  'project-manager': 'PM',
  'tech-lead': 'TL',
  'code-reviewer': 'REV',
  'qa-engineer': 'QA',
  'security-engineer': 'SEC',
};

/**
 * Resolves who is acting. A developer agent only counts as DEV when it is the task's assigned author: an
 * unassigned developer has no class at all, so it cannot drive any transition.
 */
export function actorClass(actor: Actor, assignedAuthor: string | null): ActorClass | null {
  switch (actor.type) {
    case 'human':
      return 'PO';
    case 'system':
    case 'service':
      return 'SYS';
    case 'agent':
      if (assignedAuthor !== null && actor.agent === assignedAuthor) return 'DEV';
      return AGENT_CLASSES[actor.agent] ?? null;
    default:
      return null;
  }
}
