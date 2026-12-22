/** A finding as the contract or the review_findings row has it. */
interface FindingText {
  severity: string;
  category: string;
  title: string;
  rationale: string;
  blocking: boolean;
  file?: string | null;
  line?: number | null;
  suggestion?: string | null;
}

const label = (f: FindingText) => `**${f.severity}**${f.blocking ? ' (blocking)' : ''}`;

/**
 * IN-91: a recorded review as one GitHub review. Every finding is in the body, so none is lost when GitHub refuses
 * an inline line; the ones with a file and a line are also inline comments. Escaping is the posting service's (IN-86).
 */
export function renderReview(r: { outcome: string; summary: string }, findings: FindingText[]): { body: string; comments: { path: string; line: number; body: string }[] } {
  // Bold, not a heading: the posting service escapes line-leading `#` in the whole body (IN-86).
  const lines = [`**Aether code review: ${r.outcome}**`, '', r.summary, ''];
  if (!findings.length) lines.push('No findings.');
  for (const f of findings) {
    const where = f.file ? ` — \`${f.file}${f.line ? `:${f.line}` : ''}\`` : '';
    lines.push(`- ${label(f)} ${f.category}: ${f.title}${where}`, `  ${f.rationale}`);
    if (f.suggestion) lines.push(`  Suggestion: ${f.suggestion}`);
  }
  const comments = findings
    .filter((f): f is FindingText & { file: string; line: number } => !!f.file && typeof f.line === 'number' && f.line > 0)
    .map((f) => ({ path: f.file, line: f.line, body: [`${label(f)} ${f.title}`, f.rationale, ...(f.suggestion ? [`Suggestion: ${f.suggestion}`] : [])].join('\n\n') }));
  return { body: lines.join('\n'), comments };
}
