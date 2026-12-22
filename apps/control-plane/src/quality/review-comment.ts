import { scrub } from '../common/redaction.js';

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

/** A security_findings row as renderSecurity reads it. */
interface SecurityFindingText {
  source: string;
  scanner: string | null;
  severity: string;
  cwe: string | null;
  file: string | null;
  line: number | null;
  title: string;
  status: string;
  details: Record<string, unknown>;
}
const RANK: Record<string, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };

/** What the developer is told to do about a finding: the agent's triage remediation, or a manual finding's own. */
export function remediationOf(details: Record<string, unknown>): string | null {
  const triage = details.triage as { remediation?: unknown } | undefined;
  const r = triage?.remediation ?? details.remediation;
  return typeof r === 'string' && r ? r : null;
}

/**
 * IN-106: a security review as one GitHub review: the verdict, then each open finding (CRITICAL/HIGH first) with its
 * severity, CWE and location, inline where it has a line. Never the raw scanner report; every text is scrubbed of
 * credential-shaped strings (TH7), the agent's included.
 */
export function renderSecurity(
  r: { outcome: string; summary: string },
  findings: SecurityFindingText[],
): { body: string; comments: { path: string; line: number; body: string }[] } {
  const open = findings.filter((f) => f.status === 'open').sort((a, b) => (RANK[a.severity] ?? 9) - (RANK[b.severity] ?? 9));
  const head = (f: SecurityFindingText) => `**${f.severity}**${f.cwe ? ` ${f.cwe}` : ''} ${f.title}`;
  const lines = [`**Aether security review: ${r.outcome}**`, '', r.summary, ''];
  if (!open.length) lines.push('No open findings.');
  for (const f of open) {
    const where = f.file ? ` — \`${f.file}${f.line ? `:${f.line}` : ''}\`` : '';
    lines.push(`- ${head(f)}${where} (${f.source === 'scanner' ? f.scanner : 'manual review'})`);
    const fix = remediationOf(f.details);
    if (fix) lines.push(`  Remediation: ${fix}`);
  }
  if (r.outcome === 'BLOCK') lines.push('', 'Open CRITICAL or HIGH findings block approval until fixed, or until a person triages them.');
  const comments = open
    .filter((f): f is SecurityFindingText & { file: string; line: number } => !!f.file && typeof f.line === 'number' && f.line > 0)
    .map((f) => {
      const fix = remediationOf(f.details);
      return { path: f.file, line: f.line, body: scrub([head(f), ...(fix ? [`Remediation: ${fix}`] : [])].join('\n\n')) };
    });
  return { body: scrub(lines.join('\n')), comments };
}
