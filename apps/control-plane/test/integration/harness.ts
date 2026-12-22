import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import type { INestApplication, Type } from '@nestjs/common';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { Pool } from 'pg';
import request from 'supertest';
import { AuthService } from '../../src/auth/auth.service.js';
import { createApp } from '../../src/bootstrap.js';
import { loadConfig, type AppConfig } from '../../src/config/config.js';
import { migrate } from '../../src/database/migrator.js';

export const MIGRATIONS_DIR = join(import.meta.dirname, '..', '..', 'migrations');
export const OWNER = { email: 'owner@aether.test', displayName: 'Product Owner', password: 'correct horse battery staple' };

export interface Infra {
  pg: StartedPostgreSqlContainer;
  redis: StartedRedisContainer;
  /** Pool connected as the DB owner (superuser in the test container): for assertions and fault injection. */
  ownerPool: Pool;
  secrets: { dbOwner: string; dbApp: string; redis: string };
  stop(): Promise<void>;
}

/** Starts Postgres (pgvector) + Redis and applies migrations exactly like the `migrate` compose service. */
export async function startInfra(): Promise<Infra> {
  const secrets = { dbOwner: hex(), dbApp: hex(), redis: hex() };
  const [pg, redis] = await Promise.all([
    new PostgreSqlContainer('pgvector/pgvector:pg16').withUsername('aether_owner').withPassword(secrets.dbOwner).withDatabase('aether').start(),
    new RedisContainer('redis:7.4-alpine').withPassword(secrets.redis).start(),
  ]);
  const ownerConn = { host: pg.getHost(), port: pg.getPort(), database: 'aether', user: 'aether_owner', password: secrets.dbOwner };
  await migrate(ownerConn, MIGRATIONS_DIR, { appRolePassword: secrets.dbApp });
  const ownerPool = new Pool(ownerConn);
  ownerPool.on('error', () => {}); // idle clients are terminated when the container stops (57P01)
  return {
    pg,
    redis,
    ownerPool,
    secrets,
    async stop() {
      await ownerPool.end();
      await Promise.all([pg.stop(), redis.stop()]);
    },
  };
}

function hex(): string {
  return randomBytes(16).toString('hex');
}

/** Builds config through the real loader (so secrets get registered for redaction), pointed at the test infra. */
export function testConfig(infra: Infra, overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    DB_HOST: infra.pg.getHost(),
    DB_PORT: String(infra.pg.getPort()),
    DB_NAME: 'aether',
    DB_USER: 'aether_app',
    DB_PASSWORD: infra.secrets.dbApp,
    REDIS_HOST: infra.redis.getHost(),
    REDIS_PORT: String(infra.redis.getMappedPort(6379)),
    REDIS_PASSWORD: infra.secrets.redis,
    KEK: randomBytes(32).toString('base64'),
    TOKEN_SIGNING_KEY: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    RUNTIME_SERVICE_TOKEN: randomBytes(32).toString('base64url'),
    EXECUTOR_SERVICE_TOKEN: randomBytes(32).toString('base64url'),
    EVIDENCE_SIGNING_KEY: randomBytes(32).toString('base64url'),
    BACKGROUND_JOBS: 'false',
    API_VALIDATE_RESPONSES: 'true',
    ...overrides,
  });
}

export class LogCapture extends Writable {
  readonly lines: string[] = [];
  override _write(chunk: Buffer, _enc: BufferEncoding, cb: () => void): void {
    this.lines.push(chunk.toString());
    cb();
  }
  text(): string {
    return this.lines.join('');
  }
}

export interface TestApp {
  app: INestApplication;
  config: AppConfig;
  logs: LogCapture;
  http: ReturnType<typeof request>;
  close(): Promise<void>;
}

export async function startApp(infra: Infra, overrides: Record<string, string> = {}, extraModules: Type[] = []): Promise<TestApp> {
  const config = testConfig(infra, overrides);
  const logs = new LogCapture();
  const app = await createApp({ config, logDestination: logs, extraModules });
  await app.init();
  return { app, config, logs, http: request(app.getHttpServer()), close: () => app.close() };
}

export async function createOwner(t: TestApp): Promise<void> {
  await t.app.get(AuthService).createOwner(OWNER);
}

/** Logs in through the real endpoint; returns a cookie-keeping agent and the CSRF token. */
export async function login(t: TestApp, totpCode?: string) {
  const agent = request.agent(t.app.getHttpServer());
  const res = await agent.post('/api/v1/auth/login').send({ email: OWNER.email, password: OWNER.password, ...(totpCode ? { totpCode } : {}) });
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { agent, csrf: res.body.csrfToken as string, user: res.body.user as { id: string } };
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

export function usage(durationMs = 0) {
  return { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0, llmCalls: 0, toolCalls: 0, durationMs };
}

export async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 30_000, intervalMs = 200): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`waitFor timed out after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
