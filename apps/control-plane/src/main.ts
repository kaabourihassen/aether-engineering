// Telemetry must be initialised before any instrumented module (http, express, pg, ioredis) is imported.
import './telemetry/otel.js';
import 'reflect-metadata';
import { createApp } from './bootstrap.js';
import { loadConfig } from './config/config.js';

const config = loadConfig();
const app = await createApp({ config });
await app.listen(config.PORT, '0.0.0.0');
