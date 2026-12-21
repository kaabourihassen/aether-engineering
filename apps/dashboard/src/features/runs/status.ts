import type { Run } from '../../api/types';

export const TERMINAL: ReadonlySet<Run['status']> = new Set(['SUCCEEDED', 'FAILED', 'NEEDS_HUMAN', 'BLOCKED', 'CANCELLED', 'LOST']);
export const runKey = (id: string) => ['run', id] as const;
