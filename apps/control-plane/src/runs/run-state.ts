import type { RunStatus } from '../database/schema.js';

/**
 * Agent-run lifecycle (distinct from the task state machine of blueprint 12).
 *
 *   QUEUED ─claim→ CLAIMED ─first heartbeat/event→ RUNNING ─complete→ SUCCEEDED | FAILED | NEEDS_HUMAN | BLOCKED | CANCELLED | PAUSED
 *   CLAIMED/RUNNING ─infra failure (retryable)→ QUEUED      CLAIMED/RUNNING ─lease expired→ LOST (reaper; new attempt row)
 *   QUEUED ─cancel→ CANCELLED     PAUSED ─resume→ QUEUED     PAUSED ─cancel→ CANCELLED
 *   QUEUED ─project paused (M6c)→ PAUSED     QUEUED ─budget spent at claim (M7c)→ NEEDS_HUMAN
 */
const TRANSITIONS: Record<RunStatus, readonly RunStatus[]> = {
  QUEUED: ['CLAIMED', 'CANCELLED', 'PAUSED', 'NEEDS_HUMAN'],
  CLAIMED: ['RUNNING', 'QUEUED', 'LOST', 'FAILED', 'SUCCEEDED', 'NEEDS_HUMAN', 'BLOCKED', 'CANCELLED', 'PAUSED'],
  RUNNING: ['QUEUED', 'LOST', 'FAILED', 'SUCCEEDED', 'NEEDS_HUMAN', 'BLOCKED', 'CANCELLED', 'PAUSED'],
  PAUSED: ['QUEUED', 'CANCELLED'],
  SUCCEEDED: [],
  FAILED: [],
  NEEDS_HUMAN: [],
  BLOCKED: [],
  CANCELLED: [],
  LOST: [],
};

export const ACTIVE_STATUSES: readonly RunStatus[] = ['CLAIMED', 'RUNNING'];
export const TERMINAL_STATUSES: readonly RunStatus[] = ['SUCCEEDED', 'FAILED', 'NEEDS_HUMAN', 'BLOCKED', 'CANCELLED', 'LOST'];

export function canTransition(from: RunStatus, to: RunStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isActive(status: RunStatus): boolean {
  return ACTIVE_STATUSES.includes(status);
}

/** Maps the runtime's reported result status to the authoritative run status. */
export function statusFromResult(result: 'succeeded' | 'failed' | 'needs_human' | 'blocked' | 'cancelled' | 'paused'): RunStatus {
  const map = {
    succeeded: 'SUCCEEDED',
    failed: 'FAILED',
    needs_human: 'NEEDS_HUMAN',
    blocked: 'BLOCKED',
    cancelled: 'CANCELLED',
    paused: 'PAUSED',
  } as const satisfies Record<string, RunStatus>;
  return map[result];
}

/** Exponential re-queue delay after an infrastructure failure: 5 s, 10 s, 20 s … capped at 5 min. */
export function infraRetryDelayMs(failures: number): number {
  return Math.min(5_000 * 2 ** Math.max(0, failures - 1), 300_000);
}

/**
 * IN-157 (2026-12-30): when a run failed on a subscription usage limit ("You've hit your 5-hour limit · resets
 * 1:10am (UTC)"), the time to dispatch it again: a minute after the next occurrence of the reset, or 30 minutes from
 * now when the reset cannot be read. Null for any other failure, which keeps the usual backoff and retry budget.
 */
export function usageLimitRetryAt(code: string, message: string, now: Date = new Date()): Date | null {
  if (code !== 'LLM_UNAVAILABLE' || !/\b429\b/.test(message) || !/hit your .*limit/i.test(message)) return null;
  const reset = /resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(UTC\)/i.exec(message);
  if (!reset) return new Date(now.getTime() + 30 * 60_000);
  const hour = (Number(reset[1]) % 12) + (reset[3]!.toLowerCase() === 'pm' ? 12 : 0);
  const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, Number(reset[2] ?? 0)));
  if (at.getTime() <= now.getTime()) at.setUTCDate(at.getUTCDate() + 1);
  return new Date(at.getTime() + 60_000);
}
