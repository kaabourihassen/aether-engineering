/**
 * Log/trace redaction (blueprint 13, TH7).
 *
 * Two layers:
 *  1. Known secret values: every secret the process loads is registered here and replaced verbatim.
 *  2. Credential-shaped patterns: GitHub tokens, Anthropic/OpenAI-style keys, JWTs, PEM private keys.
 */
const knownSecrets = new Set<string>();
const MIN_SECRET_LENGTH = 8;

const PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-[A-Za-z0-9]{20,}\b/g,
  /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}\b/g, // AWS access key ids
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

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

/** Test helper. */
export function _resetKnownSecrets(): void {
  knownSecrets.clear();
}
