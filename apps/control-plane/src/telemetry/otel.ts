/**
 * OpenTelemetry bootstrap. Imported FIRST by main.ts so instrumentations patch http/express/pg/ioredis before
 * they are loaded. Disabled when OTEL_EXPORTER_OTLP_ENDPOINT is unset (tests, bare local runs).
 *
 * W3C trace context propagates over HTTP automatically and through BullMQ jobs via the `traceparent` field
 * (outbox → job → Python runtime → back over HTTP), giving one trace per run (blueprint 01 R6).
 */
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { IORedisInstrumentation } from '@opentelemetry/instrumentation-ioredis';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { NodeSDK } from '@opentelemetry/sdk-node';

const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
let sdk: NodeSDK | undefined;

if (endpoint) {
  sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME ?? 'aether-control-plane',
    traceExporter: new OTLPTraceExporter({ url: `${endpoint.replace(/\/$/, '')}/v1/traces` }),
    instrumentations: [
      new HttpInstrumentation({
        // Don't trace health polling.
        ignoreIncomingRequestHook: (req) => req.url === '/api/v1/health',
      }),
      new ExpressInstrumentation(),
      new PgInstrumentation({ enhancedDatabaseReporting: false }),
      new IORedisInstrumentation(),
    ],
  });
  sdk.start();
}

export async function shutdownTelemetry(): Promise<void> {
  await sdk?.shutdown();
}
