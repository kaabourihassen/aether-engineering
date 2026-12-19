/** "human", "agent tech-lead", "system planning"… from an audit actor (doc 12 transitions, approvals). */
export function actorLabel(actor: Record<string, unknown> | null | undefined): string {
  if (!actor) return '—';
  const a = actor as { type?: string; agent?: string; component?: string; service?: string; userId?: string };
  switch (a.type) {
    case 'agent':
      return `agent ${a.agent ?? ''}`.trim();
    case 'system':
      return `system ${a.component ?? ''}`.trim();
    case 'service':
      return `service ${a.service ?? ''}`.trim();
    case 'human':
      return 'Product Owner';
    default:
      return a.type ?? '—';
  }
}
