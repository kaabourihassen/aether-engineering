import { type CallHandler, type ExecutionContext, Injectable, Logger, type NestInterceptor, StreamableFile } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { map, type Observable } from 'rxjs';
import { ProblemException } from '../common/problem.js';
import { API_CONTRACT, type ApiContractSpec } from './api-contract.decorator.js';

/**
 * Test-mode contract check (IN-39, API_VALIDATE_RESPONSES): every JSON response must match its route's
 * response schema, as serialised. A mismatch is a 500, so the integration suite doubles as the contract test.
 */
@Injectable()
export class ResponseValidationInterceptor implements NestInterceptor {
  private readonly logger = new Logger('ApiContract');
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const contract = this.reflector.get<ApiContractSpec | undefined>(API_CONTRACT, context.getHandler());
    if (!contract?.response || contract.stream) return next.handle();
    const schema = contract.response;
    return next.handle().pipe(
      map((value: unknown) => {
        if (value instanceof StreamableFile || value === undefined) return value;
        const result = schema.safeParse(JSON.parse(JSON.stringify(value)));
        if (!result.success) {
          const req = context.switchToHttp().getRequest<Request>();
          this.logger.error({ msg: 'api.response_contract_violation', route: `${req.method} ${(req.route as { path?: string } | undefined)?.path ?? req.path}`, issues: result.error.issues });
          throw new ProblemException(500, 'INTERNAL', 'Response broke its API contract');
        }
        return value;
      }),
    );
  }
}
