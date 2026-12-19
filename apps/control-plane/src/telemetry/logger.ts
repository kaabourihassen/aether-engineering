import { trace } from '@opentelemetry/api';
import type { Params } from 'nestjs-pino';
import { REDACT_PATHS, scrub } from '../common/redaction.js';

/**
 * Structured JSON logging (pino) with two redaction layers: structural paths (headers, password fields…) and a
 * final scrub of every serialized line for known secret values and credential patterns (blueprint 13 TH7).
 */
export function loggerParams(level: string, destination?: NodeJS.WritableStream): Params {
  return {
    pinoHttp: [
      {
        level,
        redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
        hooks: { streamWrite: (line: string) => scrub(line) },
        mixin() {
          const ctx = trace.getActiveSpan()?.spanContext();
          return ctx ? { traceId: ctx.traceId, spanId: ctx.spanId } : {};
        },
        autoLogging: { ignore: (req) => req.url === '/api/v1/health' },
        serializers: {
          req: (req: { id: unknown; method: string; url: string }) => ({ id: req.id, method: req.method, url: req.url }),
        },
      },
      ...(destination ? [destination] : []),
    ] as Params['pinoHttp'],
  };
}
