/**
 * The enablement gate (IN-75, doc 10 §9): the default branch is protected when a ruleset requires a pull request with
 * at least one approving review (a required PR also blocks direct pushes), or classic protection requires reviews.
 * Without Administration read the App cannot see classic protection: it then counts as unprotected.
 */
export type ClassicProtection = Record<string, unknown> | null | 'forbidden';

export interface ProtectionAssessment {
  protected: boolean;
  findings: string[];
}

export function assessProtection(input: { rules: unknown[] | null; classic: ClassicProtection }): ProtectionAssessment {
  const findings: string[] = [];
  const prRules = (input.rules ?? []).filter((r): r is { type: string; parameters?: Record<string, unknown> } => isObject(r) && r.type === 'pull_request');
  if (prRules.some((r) => reviewCount(r.parameters) >= 1)) return { protected: true, findings: [] };
  findings.push(prRules.length ? 'pull request reviews are not required' : 'no ruleset requires a pull request on the default branch');

  if (input.classic === 'forbidden') {
    findings.push('branch protection is not verifiable without Administration read: use a ruleset, or request an override');
  } else if (input.classic === null) {
    findings.push('the default branch has no classic branch protection');
  } else if (reviewCount(input.classic.required_pull_request_reviews as Record<string, unknown> | undefined) >= 1) {
    return { protected: true, findings: [] };
  } else {
    findings.push('classic branch protection does not require pull request reviews');
  }
  return { protected: false, findings };
}

function reviewCount(params: Record<string, unknown> | undefined): number {
  const n = isObject(params) ? params.required_approving_review_count : undefined;
  return typeof n === 'number' ? n : 0;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
