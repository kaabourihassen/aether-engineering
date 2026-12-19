import { SetMetadata } from '@nestjs/common';
import type { VerifiedCapability } from './capability-tokens.service.js';

export type UserRole = 'owner' | 'maintainer' | 'viewer';
export type ServiceKind = 'agent_runtime' | 'executor';

export interface SessionUser {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  mfaEnabled: boolean;
}

export type AuthContext =
  | { kind: 'session'; user: SessionUser; session: { id: string; csrfToken: string; mfaVerifiedAt: Date | null } }
  | { kind: 'service'; service: ServiceKind }
  | { kind: 'capability'; capability: VerifiedCapability }
  | { kind: 'public' };

declare module 'express' {
  interface Request {
    auth?: AuthContext;
  }
}

/**
 * Authentication mode of a route. The global AuthGuard is DEFAULT-DENY: a route without @Auth requires a
 * human session (and CSRF token for mutations).
 */
export type AuthMode = 'public' | 'session' | 'capability' | { service: ServiceKind[] };
export const AUTH_MODE = 'aether:auth-mode';
export const Auth = (mode: AuthMode) => SetMetadata(AUTH_MODE, mode);

export const ROLES = 'aether:roles';
/** Restricts a session route to the given human roles. */
export const Roles = (...roles: UserRole[]) => SetMetadata(ROLES, roles);

export const SESSION_COOKIE = 'aether_session';
export const CSRF_HEADER = 'x-csrf-token';
