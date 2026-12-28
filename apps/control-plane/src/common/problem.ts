import {
  ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { ContractViolationError } from '@aether/contracts';
import type { Response } from 'express';
import { z } from 'zod';

/** Stable error codes (blueprint 09 §6). */
export type ErrorCode =
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'VALIDATION_FAILED'
  | 'CONTRACT_VIOLATION'
  | 'INVALID_TRANSITION'
  | 'ACTOR_NOT_PERMITTED'
  | 'GUARD_FAILED'
  | 'DEPENDENCY_CYCLE'
  | 'ALREADY_EXISTS'
  | 'VERSION_CONFLICT'
  | 'PRECONDITION_REQUIRED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'IDEMPOTENCY_KEY_REQUIRED'
  | 'POLICY_DENIED'
  | 'MFA_REQUIRED'
  | 'RUN_NOT_ACTIVE'
  | 'PROJECT_PAUSED'
  | 'PROJECT_NOT_ACTIVE'
  | 'PROJECT_NOT_PAUSED'
  | 'RUN_NOT_CLAIMABLE'
  | 'LEASE_LOST'
  | 'RATE_LIMITED'
  | 'EVIDENCE_SIGNATURE_INVALID'
  | 'UPSTREAM_EXECUTOR'
  | 'ARTIFACT_INTEGRITY'
  | 'ARTIFACT_EXPIRED'
  | 'DLQ_RETRY_UNSAFE'
  | 'DLQ_ALREADY_RESOLVED'
  | 'UPSTREAM_GITHUB'
  | 'GITHUB_NOT_CONFIGURED'
  | 'STALE_HEAD'
  | 'REVIEW_REFUSED'
  | 'QA_REFUSED'
  | 'SECURITY_REFUSED'
  | 'STALE_APPROVAL'
  | 'REVISION_IN_PROGRESS'
  | 'APPROVAL_NOT_DECIDABLE'
  | 'INTERNAL';

export class ProblemException extends HttpException {
  constructor(
    status: number,
    readonly code: ErrorCode,
    title: string,
    readonly detail?: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(title, status);
  }
}

export const problems = {
  unauthenticated: (detail?: string) => new ProblemException(401, 'UNAUTHENTICATED', 'Authentication required', detail),
  forbidden: (detail?: string) => new ProblemException(403, 'FORBIDDEN', 'Forbidden', detail),
  notFound: (what: string) => new ProblemException(404, 'NOT_FOUND', 'Not found', `${what} not found`),
  validation: (errors: unknown[]) => new ProblemException(400, 'VALIDATION_FAILED', 'Validation failed', undefined, { errors }),
  conflict: (code: ErrorCode, detail: string, extra: Record<string, unknown> = {}) =>
    new ProblemException(409, code, 'Conflict', detail, extra),
  /** The executor cannot answer now: the caller retries the same request later (doc 09 §6 UPSTREAM_EXECUTOR). */
  upstreamExecutor: (detail: string) => new ProblemException(503, 'UPSTREAM_EXECUTOR', 'Service unavailable', detail),
  /** GitHub failed or is unreachable (doc 09 §6); nothing was changed. */
  upstreamGithub: (detail: string) => new ProblemException(502, 'UPSTREAM_GITHUB', 'Bad gateway', detail),
  githubNotConfigured: () =>
    new ProblemException(503, 'GITHUB_NOT_CONFIGURED', 'Service unavailable', 'No GitHub App is configured (docs/github-app.md)'),
};

/** Parses a request body with a zod schema, mapping failures to a 400 problem. */
export function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.infer<S> {
  const r = schema.safeParse(body);
  if (!r.success) {
    throw problems.validation(r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  return r.data;
}

@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger('ProblemFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    let status = 500;
    let body: Record<string, unknown>;
    if (exception instanceof ProblemException) {
      status = exception.getStatus();
      body = { title: exception.message, code: exception.code, detail: exception.detail, ...exception.extra };
    } else if (exception instanceof ContractViolationError) {
      status = 422;
      body = {
        title: 'Contract violation',
        code: 'CONTRACT_VIOLATION',
        detail: `Payload does not match ${exception.contract}`,
        errors: exception.errors.map((e) => ({ path: e.instancePath, message: e.message })),
      };
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const code = status === 404 ? 'NOT_FOUND' : status === 401 ? 'UNAUTHENTICATED' : status === 403 ? 'FORBIDDEN' : 'VALIDATION_FAILED';
      body = { title: exception.message, code };
    } else {
      this.logger.error(exception instanceof Error ? exception.stack ?? exception.message : String(exception));
      body = { title: 'Internal error', code: 'INTERNAL' };
    }
    res
      .status(status)
      .type('application/problem+json')
      .json({ type: `https://aether.local/problems/${String(body.code).toLowerCase()}`, status, ...body });
  }
}

export { HttpStatus };
