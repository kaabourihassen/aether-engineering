import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Controller, Get, Module } from '@nestjs/common';
import { z } from 'zod';
import { Auth } from '../../src/auth/auth.types.js';
import { ApiContract } from '../../src/openapi/api-contract.decorator.js';
import { type Infra, startApp, startInfra, type TestApp } from './harness.js';

@Auth('public')
@Controller('api/v1/test-contract')
class BrokenController {
  @Get()
  @ApiContract({ summary: 'breaks its contract', response: z.object({ id: z.string() }) })
  get() {
    return { id: 1 };
  }
}
@Module({ controllers: [BrokenController] })
class BrokenModule {}

// One app per process: nestjs-pino keeps a process-wide root logger, so a second app's logs would land in the first's capture.
let infra: Infra;
let t: TestApp;
beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra, {}, [BrokenModule]);
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

describe('OpenAPI (IN-39)', () => {
  it('serves the document the build committed', async () => {
    const res = await t.http.get('/api/v1/openapi.json');
    expect(res.status).toBe(200);
    const committed = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'openapi.json'), 'utf8')) as unknown;
    const served = res.body as { paths: Record<string, unknown> };
    expect(served.paths['/api/v1/test-contract']).toBeDefined(); // this file's own test route
    delete served.paths['/api/v1/test-contract'];
    expect(served).toEqual(committed);
  });

  it('fails a response that breaks its contract', async () => {
    const res = await t.http.get('/api/v1/test-contract');
    expect(res.status).toBe(500);
    expect(t.logs.text()).toContain('api.response_contract_violation');
  });
});
