/**
 * The enablement gate (IN-75, doc 10 §9): the default branch is protected when a ruleset requires a pull request with
 * at least one approving review (a required PR also blocks direct pushes), or classic protection requires reviews.
 * Without Administration read the App cannot see classic protection: it then counts as unprotected. A ruleset the App
 * itself may bypass (IN-80: `current_user_can_bypass` of `always` or `pull_requests_only`) does not count.
 */
export type ClassicProtection = Record<string, unknown> | null | 'forbidden';

export interface ProtectionAssessment {
  protected: boolean;
  findings: string[];
}

export interface RulesetInfo {
  name: string;
  current_user_can_bypass?: string;
}

const BYPASSES = new Set(['always', 'pull_requests_only']);

export function assessProtection(input: { rules: unknown[] | null; classic: ClassicProtection; rulesets?: Record<number, RulesetInfo> }): ProtectionAssessment {
  const findings: string[] = [];
  const prRules = (input.rules ?? []).filter(
    (r): r is { type: string; ruleset_id?: number; parameters?: Record<string, unknown> } => isObject(r) && r.type === 'pull_request',
  );
  const reviewed = prRules.filter((r) => reviewCount(r.parameters) >= 1);
  const bypassable = (r: { ruleset_id?: number }) => {
    const rs = r.ruleset_id === undefined ? undefined : input.rulesets?.[r.ruleset_id];
    return rs !== undefined && BYPASSES.has(rs.current_user_can_bypass ?? '');
  };
  if (reviewed.some((r) => !bypassable(r))) return { protected: true, findings: [] };
  for (const r of reviewed) findings.push(`the App can bypass the ruleset ${input.rulesets![r.ruleset_id!]!.name}`);
  if (!reviewed.length) findings.push(prRules.length ? 'pull request reviews are not required' : 'no ruleset requires a pull request on the default branch');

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
