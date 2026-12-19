import type { Request } from 'express';
import type { Actor } from '../audit/audit-hash.js';
import { problems } from './problem.js';

/** The signed-in user's id; routes using it are `@Auth('session')`, so a missing session is a bug, not a 500. */
export function sessionUserId(req: Request): string {
  if (req.auth?.kind !== 'session') throw problems.unauthenticated();
  return req.auth.user.id;
}

export const sessionActor = (req: Request): Actor => ({ type: 'human', userId: sessionUserId(req) });
