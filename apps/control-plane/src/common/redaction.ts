/**
 * Log/trace redaction (blueprint 13, TH7).
 *
 * Two layers:
 *  1. Known secret values: every secret the process loads is registered here and replaced verbatim.
 *  2. Credential-shaped patterns (`SECRET_PATTERNS` in @aether/contracts): GitHub tokens, provider keys, JWTs, PEM
 *     private keys, password hashes, TOTP URIs, bearer headers.
 */
import { SECRET_PATTERNS } from '@aether/contracts';

const knownSecrets = new Set<string>();
const MIN_SECRET_LENGTH = 8;

// Shared with the API response scans (M6 AC 4): one list of credential shapes.
const PATTERNS: RegExp[] = SECRET_PATTERNS.map((p) => new RegExp(p.source, 'g'));

export const REDACTED = '[REDACTED]';

export function registerSecret(value: string): void {
  if (value && value.length >= MIN_SECRET_LENGTH) {
    knownSecrets.add(value);
    // Also catch the JSON-escaped form (e.g. PEM keys with newlines inside a JSON log line).
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value) knownSecrets.add(escaped);
  }
}

export function scrub(text: string): string {
  let out = text;
  for (const secret of knownSecrets) {
    if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  }
  for (const re of PATTERNS) out = out.replace(re, REDACTED);
  return out;
}

/** Field paths that pino must always censor (structure-based redaction, in addition to scrub()). */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-csrf-token"]',
  'res.headers["set-cookie"]',
  '*.password',
  '*.totpCode',
  '*.capabilityToken',
  '*.token',
  '*.secret',
];

/** Test helper: every registered value (the response scans check none of them is served). */
export function registeredSecrets(): string[] {
  return [...knownSecrets];
}

/** Test helper. */
export function _resetKnownSecrets(): void {
  knownSecrets.clear();
}
