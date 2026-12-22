import type { Finding } from '@aether/contracts';
import { describe, expect, it } from 'vitest';
import { renderReview } from '../../src/quality/review-comment.js';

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
