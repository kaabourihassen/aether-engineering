import { describe, expect, it } from 'vitest';
import { assessProtection } from '../../src/github/branch-protection.js';

const prRule = (count: number) => ({ type: 'pull_request', parameters: { required_approving_review_count: count } });

describe('branch protection assessment (IN-75)', () => {
  it('a pull_request rule with 1 required approval is protected', () => {
    expect(assessProtection({ rules: [{ type: 'deletion' }, prRule(1)], classic: 'forbidden' })).toEqual({ protected: true, findings: [] });
  });

  it("a pull_request rule with 0 approvals → 'pull request reviews are not required'", () => {
    const r = assessProtection({ rules: [prRule(0)], classic: 'forbidden' });
    expect(r.protected).toBe(false);
    expect(r.findings).toContain('pull request reviews are not required');
  });

  it("no rules and classic forbidden → 'branch protection is not verifiable…'", () => {
    const r = assessProtection({ rules: [], classic: 'forbidden' });
    expect(r.protected).toBe(false);
    expect(r.findings).toContain('no ruleset requires a pull request on the default branch');
    expect(r.findings.some((f) => f.startsWith('branch protection is not verifiable'))).toBe(true);
  });

  it('classic with required reviews is protected', () => {
    expect(assessProtection({ rules: [], classic: { required_pull_request_reviews: { required_approving_review_count: 2 } } })).toEqual({ protected: true, findings: [] });
  });

  it('classic without reviews → finding', () => {
    const r = assessProtection({ rules: null, classic: { enforce_admins: { enabled: true } } });
    expect(r.protected).toBe(false);
    expect(r.findings).toContain('classic branch protection does not require pull request reviews');
  });

  it('no classic protection at all → finding', () => {
    const r = assessProtection({ rules: [], classic: null });
    expect(r).toEqual({ protected: false, findings: ['no ruleset requires a pull request on the default branch', 'the default branch has no classic branch protection'] });
  });
});
