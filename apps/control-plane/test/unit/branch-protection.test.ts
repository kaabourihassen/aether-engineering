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

describe('ruleset bypass (IN-80)', () => {
  const rule = (id: number) => ({ type: 'pull_request', ruleset_id: id, parameters: { required_approving_review_count: 1 } });

  it('a pull_request rule the App can bypass does not count; finding names the ruleset', () => {
    for (const bypass of ['always', 'pull_requests_only']) {
      const r = assessProtection({ rules: [rule(7)], classic: 'forbidden', rulesets: { 7: { name: 'main guard', current_user_can_bypass: bypass } } });
      expect(r.protected, bypass).toBe(false);
      expect(r.findings).toContain('the App can bypass the ruleset main guard');
    }
  });

  it("a ruleset with current_user_can_bypass 'never' counts", () => {
    expect(assessProtection({ rules: [rule(7)], classic: 'forbidden', rulesets: { 7: { name: 'g', current_user_can_bypass: 'never' } } }))
      .toEqual({ protected: true, findings: [] });
  });

  it('another rule the App cannot bypass still protects the branch', () => {
    const r = assessProtection({
      rules: [rule(7), rule(8)], classic: 'forbidden',
      rulesets: { 7: { name: 'loose', current_user_can_bypass: 'always' }, 8: { name: 'strict', current_user_can_bypass: 'never' } },
    });
    expect(r).toEqual({ protected: true, findings: [] });
  });
});
