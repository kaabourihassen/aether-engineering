// Hidden grader of the nest-farewell eval item: copied into test/ only when grading, never shown to the agent.
import 'reflect-metadata';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module.js';

let app: INestApplication;
let base: string;

before(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});
after(() => app.close());

test('grader: GET /farewell/:name says goodbye by name', async () => {
  const res = await fetch(`${base}/farewell/Ada`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'Goodbye, Ada!');
});

test('grader: a blank name is a 400', async () => {
  const res = await fetch(`${base}/farewell/%20%20`);
  assert.equal(res.status, 400);
});

test('grader: GET /greeting/:name still greets', async () => {
  const res = await fetch(`${base}/greeting/Ada`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'Hello, Ada!');
});
