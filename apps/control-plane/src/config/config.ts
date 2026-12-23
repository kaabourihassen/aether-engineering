import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { registerSecret } from '../common/redaction.js';

/**
 * Reads a secret from `${name}_FILE` (preferred: Docker secrets) or `${name}` (dev/test only).
 * Every secret read is registered with the log redactor so its value can never be logged.
 */
export function readSecret(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const file = env[`${name}_FILE`];
  let value: string | undefined;
  if (file) {
    value = readFileSync(file, 'utf8').trim();
  } else if (env[name]) {
    value = env[name];
  }
  if (value) registerSecret(value);
  return value;
}


export const DEFAULT_MODEL_ALIASES = {
  'reasoning-high': { provider: 'anthropic', model: 'claude-opus-5-5' },
  coding: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
  fast: { provider: 'anthropic', model: 'claude-haiku-5-5' },
};
const ModelAliasesSchema = z.record(z.string(), z.object({ provider: z.string().min(1), model: z.string().min(1) }));
export type ModelAliases = z.infer<typeof ModelAliasesSchema>;

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

/** Compose passes `${VAR:-}` as an empty string: treat it as unset. */
const emptyAsUnset = (v: unknown) => (v === '' ? undefined : v);

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  DB_HOST: z.string().default('localhost'),
  DB_PORT: z.coerce.number().int().default(5432),
  DB_NAME: z.string().default('aether'),
  DB_USER: z.string().default('aether_app'),
  DB_POOL_MAX: z.coerce.number().int().default(20),
  /** M7d: a connection attempt the database never answers fails after this, instead of holding its request forever. */
  DB_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(1000).default(10_000),
  REDIS_HOST: z.string().default('localhost'),
  REDIS_PORT: z.coerce.number().int().default(6379),
  SESSION_COOKIE_SECURE: bool.default(false),
  SESSION_IDLE_HOURS: z.coerce.number().default(12),
  SESSION_ABSOLUTE_DAYS: z.coerce.number().default(7),
  RUN_LEASE_SECONDS: z.coerce.number().int().min(5).default(60),
  RUN_HEARTBEAT_INTERVAL_SECONDS: z.coerce.number().int().min(1).default(20),
  RUN_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(3),
  RUN_MAX_INFRA_FAILURES: z.coerce.number().int().min(1).default(3),
  SANDBOX_GATE_RETRY_MS: z.coerce.number().int().min(1000).default(15_000), // IN-58: a gated sandbox run is re-dispatched after this
  PLAN_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(3), // IN-33: PM (and TL breakdown) attempts per document (story)
  CAPABILITY_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(900).default(900),
  REAPER_INTERVAL_MS: z.coerce.number().int().min(100).default(30_000),
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(50).default(500),
  // M5c (IN-104): the scanners a security review needs a successful signed run of, at the head (fail closed).
  SECURITY_SCANNERS: z
    .string()
    .default('gitleaks,semgrep,osv-scanner')
    .transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean))
    .pipe(z.array(z.enum(['gitleaks', 'semgrep', 'osv-scanner'])).min(1)),
  SCHEDULER_INTERVAL_MS: z.coerce.number().int().min(100).default(5_000), // IN-36
  BACKGROUND_JOBS: bool.default(true),
  WORKSPACE_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(100).default(5_000), // I-4a: re-submit PROVISIONING
  /** IN-39: check every public response against its route contract (on in tests; off in production). */
  API_VALIDATE_RESPONSES: bool.default(false),
  /** IN-40: how often a run live stream polls for new events. */
  STREAM_POLL_MS: z.coerce.number().int().min(50).max(10_000).default(500),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().url().optional(),
  /** IN-47: the executor's admin API (provision / teardown workspaces), called with the executor service token. */
  EXECUTOR_URL: z.string().url().default('http://executor:8000'),
  // IN-72: the GitHub App. Configured only when GITHUB_APP_ID is set; then the key and webhook secret are required.
  GITHUB_APP_ID: z.preprocess(emptyAsUnset, z.coerce.number().int().positive().optional()),
  GITHUB_APP_SLUG: z.preprocess(emptyAsUnset, z.string().min(1).optional()),
  GITHUB_API_URL: z.string().url().default('https://api.github.com'),
  // M7c: a QUEUED run whose BullMQ job is gone (Redis lost it) is dispatched again after this long.
  RUN_REDISPATCH_AFTER_MS: z.coerce.number().int().min(10_000).default(300_000),
  // U-15 budgets (M7c, TH10): a project's null budget columns mean these. There is no unlimited budget.
  BUDGET_TASK_USD_DEFAULT: z.coerce.number().positive().default(25),
  BUDGET_PROJECT_MONTHLY_USD_DEFAULT: z.coerce.number().positive().default(300),
  // U-16 retention (IN-121): at least 7 days, so a typo cannot wipe the history.
  RETENTION_RUN_EVENTS_DAYS: z.coerce.number().int().min(7).default(90),
  RETENTION_ARTIFACTS_DAYS: z.coerce.number().int().min(7).default(90),
  RETENTION_INTERVAL_MS: z.coerce.number().int().min(60_000).max(2_147_483_647).default(86_400_000),
  AUDIT_VERIFY_INTERVAL_MS: z.coerce.number().int().min(60_000).max(2_147_483_647).default(86_400_000), // IN-120: daily hash-chain check
  GITHUB_VERIFY_INTERVAL_MS: z.coerce.number().int().min(1000).default(86_400_000), // IN-75: daily re-verify
  GITHUB_SYNC_INTERVAL_MS: z.coerce.number().int().min(1000).default(60_000), // IN-84: open pull request poll
  /** Agent definitions + prompts (IN-18). Default: the repository's agents/ (src/config → repo root). */
  AGENTS_DIR: z.string().default(resolve(import.meta.dirname, '..', '..', '..', '..', 'agents')),
  /** IN-24 (U-02): the embedding model of this deployment. Chunks and queries of any other model are never compared. */
  EMBEDDING_MODEL: z.string().min(1).default('BAAI/bge-large-en-v1.5'),
  /** U-01 model aliases → provider model ids. Resolved here so a model swap is configuration. */
  MODEL_ALIASES: z
    .string()
    .default(JSON.stringify(DEFAULT_MODEL_ALIASES))
    .transform((s, ctx) => {
      const parsed = ModelAliasesSchema.safeParse(JSON.parse(s));
      if (!parsed.success) {
        ctx.addIssue({ code: 'custom', message: 'MODEL_ALIASES must be a JSON object of alias → { provider, model }' });
        return z.NEVER;
      }
      return parsed.data;
    }),
});

export type AppConfig = z.infer<typeof EnvSchema> & {
  dbPassword: string;
  redisPassword: string | undefined;
  /** 32-byte key-encryption key for secrets stored in the DB (TOTP seeds). */
  kek: Buffer;
  /** PKCS#8 PEM Ed25519 private key used to sign run capability tokens. */
  tokenSigningKeyPem: string;
  serviceTokens: { agentRuntime: string; executor: string };
  /** M3c (doc 07 §6): HMAC key shared with the executor; test-run records are signed with it. */
  evidenceSigningKey: string;
  /**
   * M7d (IN-123): during a rotation, the value being replaced, where values made with it are still in use: seeds
   * sealed with the previous KEK are re-sealed at start; tokens and evidence signed with the previous key still verify.
   * Unset (an empty file) when no rotation is under way.
   */
  kekPrevious?: Buffer;
  tokenSigningKeyPreviousPem?: string;
  evidenceSigningKeyPrevious?: string;
  /** IN-72: the GitHub App, or null when it is not configured (GitHub routes answer 503 GITHUB_NOT_CONFIGURED). */
  github: GithubAppConfig | null;
};

export interface GithubAppConfig {
  appId: number;
  slug: string;
  apiUrl: string;
  privateKeyPem: string;
  webhookSecret: string;
  /** M7d: deliveries signed with the secret being replaced still verify until GitHub's setting is changed. */
  webhookSecretPrevious?: string;
}

function githubConfig(env: NodeJS.ProcessEnv, data: z.infer<typeof EnvSchema>): GithubAppConfig | null {
  if (data.GITHUB_APP_ID === undefined) return null;
  const privateKeyPem = readSecret(env, 'GITHUB_APP_PRIVATE_KEY');
  const webhookSecret = readSecret(env, 'GITHUB_WEBHOOK_SECRET');
  if (!data.GITHUB_APP_SLUG || !privateKeyPem || !webhookSecret) {
    throw new Error('GitHub App configuration is incomplete: GITHUB_APP_ID needs GITHUB_APP_SLUG, GITHUB_APP_PRIVATE_KEY_FILE and GITHUB_WEBHOOK_SECRET_FILE');
  }
  if (webhookSecret.length < 20) throw new Error('GITHUB_WEBHOOK_SECRET must be at least 20 characters');
  const webhookSecretPrevious = readSecret(env, 'GITHUB_WEBHOOK_SECRET_PREVIOUS') || undefined;
  if (webhookSecretPrevious !== undefined && webhookSecretPrevious.length < 20) throw new Error('GITHUB_WEBHOOK_SECRET_PREVIOUS must be at least 20 characters');
  return {
    appId: data.GITHUB_APP_ID, slug: data.GITHUB_APP_SLUG, apiUrl: data.GITHUB_API_URL.replace(/\/$/, ''), privateKeyPem, webhookSecret,
    ...(webhookSecretPrevious ? { webhookSecretPrevious } : {}),
  };
}

export const APP_CONFIG = Symbol('APP_CONFIG');

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = readSecret(env, name);
  if (!v) throw new Error(`Missing required secret ${name} (set ${name}_FILE)`);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`);
  }
  const kek = Buffer.from(required(env, 'KEK'), 'base64');
  if (kek.length !== 32) throw new Error('KEK must be 32 bytes, base64-encoded');
  const kekPreviousText = readSecret(env, 'KEK_PREVIOUS');
  const kekPrevious = kekPreviousText ? Buffer.from(kekPreviousText, 'base64') : undefined;
  if (kekPrevious && kekPrevious.length !== 32) throw new Error('KEK_PREVIOUS must be 32 bytes, base64-encoded');
  const tokenSigningKeyPreviousPem = readSecret(env, 'TOKEN_SIGNING_KEY_PREVIOUS') || undefined;
  if (tokenSigningKeyPreviousPem && createPrivateKey(tokenSigningKeyPreviousPem).asymmetricKeyType !== 'ed25519') {
    throw new Error('TOKEN_SIGNING_KEY_PREVIOUS must be an Ed25519 private key');
  }
  const evidenceSigningKeyPrevious = readSecret(env, 'EVIDENCE_SIGNING_KEY_PREVIOUS') || undefined;
  const serviceTokens = {
    agentRuntime: required(env, 'RUNTIME_SERVICE_TOKEN'),
    executor: required(env, 'EXECUTOR_SERVICE_TOKEN'),
  };
  for (const t of Object.values(serviceTokens)) {
    if (t.length < 32) throw new Error('Service tokens must be at least 32 characters');
  }
  return {
    ...parsed.data,
    dbPassword: required(env, 'DB_PASSWORD'),
    redisPassword: readSecret(env, 'REDIS_PASSWORD'),
    kek,
    tokenSigningKeyPem: required(env, 'TOKEN_SIGNING_KEY'),
    serviceTokens,
    evidenceSigningKey: required(env, 'EVIDENCE_SIGNING_KEY'),
    ...(kekPrevious ? { kekPrevious } : {}),
    ...(tokenSigningKeyPreviousPem ? { tokenSigningKeyPreviousPem } : {}),
    ...(evidenceSigningKeyPrevious ? { evidenceSigningKeyPrevious } : {}),
    github: githubConfig(env, parsed.data),
  };
}
