import { Controller, Get, type DynamicModule, Inject, Module, type Provider, type Type } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { z } from 'zod';
import { Auth } from '../auth/auth.types.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { ApiContract } from './api-contract.decorator.js';
import { buildOpenApi, type OpenApiDocument } from './openapi.builder.js';
import { ResponseValidationInterceptor } from './response-validation.interceptor.js';

export const OPENAPI_DOCUMENT = Symbol('OPENAPI_DOCUMENT');

@Controller('api/v1')
export class OpenApiController {
  constructor(@Inject(OPENAPI_DOCUMENT) private readonly doc: OpenApiDocument) {}

  /** The public API description the dashboard client is generated from (IN-39). */
  @Get('openapi.json')
  @Auth('public')
  @ApiContract({ summary: 'OpenAPI 3.1 document of the public API', response: z.record(z.string(), z.unknown()) })
  document() {
    return this.doc;
  }
}

@Module({})
export class OpenApiModule {
  /** `controllers`: every controller of the app, so the document covers them all (the app module passes its own). */
  static forRoot(controllers: () => Type[]): DynamicModule {
    const providers: Provider[] = [
      { provide: OPENAPI_DOCUMENT, useFactory: () => buildOpenApi(controllers()) },
      {
        provide: APP_INTERCEPTOR,
        inject: [APP_CONFIG, ResponseValidationInterceptor],
        useFactory: (config: AppConfig, interceptor: ResponseValidationInterceptor) =>
          config.API_VALIDATE_RESPONSES ? interceptor : { intercept: (_c: unknown, next: { handle: () => unknown }) => next.handle() },
      },
      ResponseValidationInterceptor,
    ];
    return { module: OpenApiModule, controllers: [OpenApiController], providers };
  }
}
