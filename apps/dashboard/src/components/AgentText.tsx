/** Agent-written text (summaries, rationales, handoffs, questions): shown as typed, never parsed as Markdown or HTML. */
export function AgentText({ text, className }: { text: string; className?: string }) {
  return <span className={['agent-text', className].filter(Boolean).join(' ')}>{text}</span>;
}

export const shortSha = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : '—');
