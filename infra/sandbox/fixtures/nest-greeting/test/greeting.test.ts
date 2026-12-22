import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module.js';
import { GreetingController } from '../src/greeting.controller.js';

test('GET /greeting/:name greets by name', async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const controller = moduleRef.get(GreetingController);
  assert.equal(controller.greet('Ada'), 'Hello, Ada!');
  await moduleRef.close();
});
