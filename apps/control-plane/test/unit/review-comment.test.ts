import type { Finding } from '@aether/contracts';
import { describe, expect, it } from 'vitest';
import { renderReview, renderSecurity } from '../../src/quality/review-comment.js';

const f = (over: Partial<Finding>): Finding => ({
  severity: 'HIGH', category: 'correctness', title: 'no header row', rationale: 'AC1 is not met', suggestion: 'emit a header', blocking: true, ...over,
});

describe('renderReview (IN-91)', () => {
  it('puts the outcome, the summary and every finding in the body', () => {
    const { body } = renderReview({ outcome: 'CHANGES_REQUESTED', summary: 'AC1 is not met.' }, [
      f({ file: 'src/export.ts', line: 3 }),
      f({ severity: 'LOW', category: 'maintainability', title: 'naming', rationale: 'unclear', suggestion: 'rename', blocking: false }),
    ]);
    expect(body).toContain('**Aether code review: CHANGES_REQUESTED**');
    expect(body).toContain('AC1 is not met.');
    expect(body).toContain('**HIGH** (blocking) correctness: no header row — `src/export.ts:3`');
    expect(body).toContain('**LOW** maintainability: naming');
    expect(body).toContain('Suggestion: rename');
  });

  it('turns only findings with a file and a line into inline comments', () => {
    const { comments } = renderReview({ outcome: 'CHANGES_REQUESTED', summary: 's' }, [
      f({ file: 'src/export.ts', line: 3 }), f({ file: 'src/a.ts' }), f({}),
    ]);
    expect(comments).toEqual([{ path: 'src/export.ts', line: 3, body: '**HIGH** (blocking) no header row\n\nAC1 is not met\n\nSuggestion: emit a header' }]);
  });

  it('says so when there are no findings', () => {
    expect(renderReview({ outcome: 'APPROVED', summary: 'Good.' }, []).body).toContain('No findings.');
  });
});

describe('renderSecurity (IN-106)', () => {
  const sec = (over: Record<string, unknown> = {}) => ({
    source: 'scanner', scanner: 'semgrep', severity: 'HIGH', cwe: 'CWE-78', file: 'src/auth.ts', line: 8, title: 'shell command from input',
    details: { ruleId: 'aether.js-command-injection' }, status: 'open', ...over,
  });

  it('names the verdict and each finding with its severity, CWE and location; inline where there is a line', () => {
    const { body, comments } = renderSecurity({ outcome: 'BLOCK', summary: 'BLOCK: 1 open finding(s)' }, [
      sec({ severity: 'MEDIUM', cwe: null, file: null, line: null, title: 'weak hash' }),
      sec({ details: { ruleId: 'x', triage: { remediation: 'use execFile with an argument list' } } }),
    ]);
    expect(body).toContain('**Aether security review: BLOCK**');
    expect(body.indexOf('HIGH')).toBeLessThan(body.indexOf('MEDIUM')); // CRITICAL/HIGH first
    expect(body).toContain('CWE-78');
    expect(body).toContain('`src/auth.ts:8`');
    expect(body).toContain('use execFile with an argument list');
    expect(comments).toEqual([{ path: 'src/auth.ts', line: 8, body: expect.stringContaining('CWE-78') }]);
  });

  it('never carries a secret, even from a gitleaks finding or the agent’s text', () => {
    const key = 'AKIA' + 'IOSFODNN7EXAMPLE';
    const { body, comments } = renderSecurity({ outcome: 'BLOCK', summary: `found ${key}` }, [
      sec({ scanner: 'gitleaks', cwe: 'CWE-798', title: `AWS key ${key}`, details: { ruleId: 'gitleaks.aws-access-token', triage: { remediation: `rotate ${key}` } } }),
    ]);
    expect(body + JSON.stringify(comments)).not.toContain('AKIA');
    expect(body).toContain('CWE-798');
  });

  it('does not list findings closed as false positives', () => {
    const { body } = renderSecurity({ outcome: 'PASS', summary: 'PASS' }, [sec({ status: 'false_positive', title: 'not real' })]);
    expect(body).not.toContain('not real');
    expect(body).toContain('No open findings.');
  });
});
