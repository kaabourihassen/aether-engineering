import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { problems } from '../common/problem.js';
import { safeEqual } from '../common/ids.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { AUTH_MODE, type AuthMode, CSRF_HEADER, ROLES, SESSION_COOKIE, type ServiceKind, type UserRole } from './auth.types.js';
import { CapabilityTokensService } from './capability-tokens.service.js';
import { SessionsService } from './sessions.service.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function bearer(req: Request): string | undefined {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7).trim() : undefined;
}

/**
 * Global DEFAULT-DENY guard (blueprint 13 §4, identity layer). Every route is a human-session route unless it
 * explicitly declares @Auth('public' | 'capability' | {service}).
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionsService,
    private readonly capabilities: CapabilityTokensService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const targets = [context.getHandler(), context.getClass()];
    const mode = this.reflector.getAllAndOverride<AuthMode | undefined>(AUTH_MODE, targets) ?? 'session';

    if (mode === 'public') {
      req.auth = { kind: 'public' };
      return true;
    }
    if (mode === 'capability') {
      const token = bearer(req);
      if (!token) throw problems.unauthenticated('Capability token required');
      try {
        req.auth = { kind: 'capability', capability: await this.capabilities.verify(token) };
      } catch {
        throw problems.unauthenticated('Invalid or expired capability token');
      }
      return true;
    }
    if (typeof mode === 'object') {
      const token = bearer(req);
      const service = token ? this.matchService(token) : undefined;
      if (!service || !mode.service.includes(service)) throw problems.unauthenticated('Service token required');
      req.auth = { kind: 'service', service };
      return true;
    }

    // Human session.
    const cookie = (req.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    const auth = cookie ? await this.sessions.authenticate(cookie) : null;
    if (!auth) throw problems.unauthenticated();
    if (!SAFE_METHODS.has(req.method)) {
      const csrf = req.headers[CSRF_HEADER];
      if (typeof csrf !== 'string' || !safeEqual(csrf, auth.session.csrfToken)) throw problems.forbidden('Missing or invalid CSRF token');
    }
    const roles = this.reflector.getAllAndOverride<UserRole[] | undefined>(ROLES, targets);
    if (roles && !roles.includes(auth.user.role)) throw problems.forbidden(`Requires role: ${roles.join(' or ')}`);
    req.auth = auth;
    return true;
  }

  private matchService(token: string): ServiceKind | undefined {
    if (safeEqual(token, this.config.serviceTokens.agentRuntime)) return 'agent_runtime';
    if (safeEqual(token, this.config.serviceTokens.executor)) return 'executor';
    return undefined;
  }
}
