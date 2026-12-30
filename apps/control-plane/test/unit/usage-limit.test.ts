import { describe, expect, it } from 'vitest';
import { usageLimitRetryAt } from '../../src/runs/run-state.js';

/** IN-157 (2026-12-30): a subscription usage limit waits for its reset instead of failing the run. */
describe('usageLimitRetryAt', () => {
  const at = (iso: string) => new Date(iso);
  const msg = (reset: string) => `Claude Code call failed (429): You've hit your 5-hour limit · resets ${reset}`;

  it('is the next occurrence of the UTC reset time, plus a minute', () => {
    expect(usageLimitRetryAt('LLM_UNAVAILABLE', msg('1:10am (UTC)'), at('2026-12-29T22:40:00Z'))).toEqual(at('2026-12-30T01:11:00Z'));
    expect(usageLimitRetryAt('LLM_UNAVAILABLE', msg('3pm (UTC)'), at('2026-12-29T09:00:00Z'))).toEqual(at('2026-12-29T15:01:00Z'));
    expect(usageLimitRetryAt('LLM_UNAVAILABLE', msg('12:30am (UTC)'), at('2026-12-29T23:00:00Z'))).toEqual(at('2026-12-30T00:31:00Z'));
  });

  it('a limit whose reset it cannot read waits 30 minutes', () => {
    expect(usageLimitRetryAt('LLM_UNAVAILABLE', "Claude Code call failed (429): You've hit your weekly limit", at('2026-12-29T22:00:00Z')))
      .toEqual(at('2026-12-29T22:30:00Z'));
    expect(usageLimitRetryAt('LLM_UNAVAILABLE', msg('Jan 2, 5pm (Europe/Paris)'), at('2026-12-29T22:00:00Z'))).toEqual(at('2026-12-29T22:30:00Z'));
  });

  it('is null for other failures', () => {
    expect(usageLimitRetryAt('LLM_UNAVAILABLE', 'Claude Code call failed (503): overloaded', at('2026-12-29T22:00:00Z'))).toBeNull();
    expect(usageLimitRetryAt('EXECUTOR_UNAVAILABLE', msg('1:10am (UTC)'), at('2026-12-29T22:00:00Z'))).toBeNull();
  });
});
