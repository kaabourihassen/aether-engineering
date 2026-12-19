import { Controller, Get, Param, Query } from '@nestjs/common';
import { z } from 'zod';
import { AppModule } from '../../src/app.module.js';
import type { AppConfig } from '../../src/config/config.js';
import { ApiContract } from '../../src/openapi/api-contract.decorator.js';
import { buildOpenApi, collectControllers, publicRoutes } from '../../src/openapi/openapi.builder.js';

describe('OpenAPI contracts (IN-39)', () => {
  it('documents every public route', () => {
    const controllers = collectControllers(AppModule.forRoot({ config: {} as AppConfig }));
    const routes = publicRoutes(controllers);
    expect(routes.length).toBeGreaterThan(30);
    const missing = routes.filter((r) => !r.contract).map((r) => `${r.method.toUpperCase()} ${r.path}`);
    expect(missing, `routes without @ApiContract:\n${missing.join('\n')}`).toEqual([]);
    expect(routes.some((r) => r.path.startsWith('/internal'))).toBe(false);
  });

  it('maps zod to OpenAPI 3.1', () => {
    @Controller('api/v1/things')
    class ThingsController {
      @Get(':id')
      @ApiContract({ summary: 's', query: z.object({ q: z.string().optional() }), response: z.object({ id: z.string().uuid() }) })
      get(@Param('id') _id: string, @Query() _q: unknown) {
        return { id: '00000000-0000-4000-8000-000000000000' };
      }
    }
    const doc = buildOpenApi([ThingsController]);
    expect(doc.openapi).toBe('3.1.0');
    const op = doc.paths['/api/v1/things/{id}']!.get!;
    expect(op.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'id', in: 'path', required: true }),
        expect.objectContaining({ name: 'q', in: 'query', required: false }),
      ]),
    );
    const ok = op.responses['200'] as { content: { 'application/json': { schema: { properties: { id: { format: string } } } } } };
    expect(ok.content['application/json'].schema.properties.id.format).toBe('uuid');
    expect(op.responses.default).toEqual({ $ref: '#/components/responses/Problem' });
  });
});
