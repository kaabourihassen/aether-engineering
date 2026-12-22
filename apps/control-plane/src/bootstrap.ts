import type { INestApplication, Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { json, raw } from 'express';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import type { AppConfig } from './config/config.js';

/** Shared by main.ts and integration tests so both run the exact same HTTP stack. */
export async function createApp(opts: { config?: AppConfig; logDestination?: NodeJS.WritableStream; extraModules?: Type[] } = {}): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(opts), { bufferLogs: true });
  app.useLogger(app.get(Logger));
  app.use(cookieParser());
  app.set('trust proxy', 'loopback');
  app.disable('x-powered-by');
  // Chunk upserts carry 1024 floats per chunk (~23 KB as JSON); up to 500 chunks (MemoryChunksUpsert) need ~12 MB.
  // Service-token route only; registered first so the global 1 MB parser sees an already-parsed body.
  app.use('/internal/v1/memory/chunks', json({ limit: '16mb' }));
  // IN-76: webhook signatures are over the exact bytes GitHub sent; GitHub caps payloads at 25 MB.
  app.use('/webhooks/github', raw({ type: () => true, limit: '25mb' }));
  app.useBodyParser('json', { limit: '1mb' });
  app.enableShutdownHooks();
  return app;
}
