#!/usr/bin/env node
/**
 * Generates the local secrets used by docker compose (infra/compose/secrets/*). Idempotent: existing files are kept
 * unless --force is given (never use --force to rotate: docs/runbooks/secret-rotation.md, `infra/rotate/rotate.sh`).
 * `AETHER_SECRETS_DIR` writes them elsewhere (the rotation drill's throwaway secrets).
 *
 * Directory mode 0700 protects the files from other host users; files are 0644 because Compose bind-mounts them with
 * host permissions and the containers run as non-root users.
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = process.env.AETHER_SECRETS_DIR
  ? resolve(process.env.AETHER_SECRETS_DIR)
  : resolve(dirname(fileURLToPath(import.meta.url)), '..', 'infra', 'compose', 'secrets');
const force = process.argv.includes('--force');

const generators = {
  db_owner_password: () => randomBytes(24).toString('hex'),
  db_app_password: () => randomBytes(24).toString('hex'),
  redis_password: () => randomBytes(24).toString('hex'),
  kek: () => randomBytes(32).toString('base64'),
  token_signing_key: () => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  runtime_service_token: () => randomBytes(32).toString('base64url'),
  executor_service_token: () => randomBytes(32).toString('base64url'),
  // M3c (doc 07 §6): the executor signs test-run evidence with it; the control plane verifies.
  evidence_signing_key: () => randomBytes(32).toString('base64url'),
  egress_admin_token: () => randomBytes(32).toString('base64url'),
  // M4a (IN-72): GitHub signs webhook deliveries with it; copy it into the GitHub App's webhook settings.
  github_webhook_secret: () => randomBytes(32).toString('hex'),
  // Optional Langfuse overlay (IN-41): infra/compose/docker-compose.observability.yml.
  langfuse_public_key: () => `pk-lf-${randomBytes(16).toString('hex')}`,
  langfuse_secret_key: () => `sk-lf-${randomBytes(24).toString('hex')}`,
  langfuse_nextauth_secret: () => randomBytes(32).toString('base64url'),
  langfuse_salt: () => randomBytes(32).toString('base64url'),
  langfuse_encryption_key: () => randomBytes(32).toString('hex'), // 64 hex characters, as Langfuse requires
  langfuse_db_password: () => randomBytes(24).toString('hex'),
  langfuse_clickhouse_password: () => randomBytes(24).toString('hex'),
  langfuse_minio_password: () => randomBytes(24).toString('hex'),
  langfuse_redis_password: () => randomBytes(24).toString('hex'),
  langfuse_admin_password: () => randomBytes(18).toString('base64url'),
};

// Provided by the operator, never generated: created empty if missing and never overwritten, not even with --force.
const placeholders = {
  anthropic_api_key: 'paste your Anthropic API key into it to enable LLM agents',
  claude_code_oauth_token: 'paste the token from `claude setup-token` into it and set LLM_PROVIDER=claude-code',
  github_app_private_key: 'save your GitHub App private key (.pem) as this file and set GITHUB_APP_ID (docs/github-app.md)',
};

// M7d (IN-123): the value being replaced while a rotation is under way; empty otherwise. Only rotate.sh writes them.
const previous = ['kek_previous', 'token_signing_key_previous', 'evidence_signing_key_previous', 'github_webhook_secret_previous'];

mkdirSync(dir, { recursive: true });
if (process.platform !== 'win32') chmodSync(dir, 0o700);
for (const [name, gen] of Object.entries(generators)) {
  const file = join(dir, name);
  if (existsSync(file) && !force) {
    console.log(`keep      ${name}`);
    continue;
  }
  writeFileSync(file, gen(), { mode: 0o644 });
  console.log(`generated ${name}`);
}
for (const [name, hint] of Object.entries(placeholders)) {
  const file = join(dir, name);
  if (existsSync(file)) {
    console.log(`keep      ${name}`);
    continue;
  }
  writeFileSync(file, '', { mode: 0o644 });
  console.log(`created   ${name} (empty: ${hint}: ${file})`);
}

for (const name of previous) {
  const file = join(dir, name);
  if (existsSync(file)) continue;
  writeFileSync(file, '', { mode: 0o644 });
  console.log(`created   ${name} (empty: no rotation under way)`);
}

// Langfuse and its stores read settings from the environment only: env files derived from the secrets above,
// rewritten on every run so they always match them.
const read = (name) => readFileSync(join(dir, name), 'utf8').trim();
const envFiles = {
  'langfuse.env': {
    DATABASE_URL: `postgresql://langfuse:${read('langfuse_db_password')}@langfuse-postgres:5432/langfuse`,
    SALT: read('langfuse_salt'),
    ENCRYPTION_KEY: read('langfuse_encryption_key'),
    NEXTAUTH_SECRET: read('langfuse_nextauth_secret'),
    CLICKHOUSE_PASSWORD: read('langfuse_clickhouse_password'),
    REDIS_AUTH: read('langfuse_redis_password'),
    LANGFUSE_S3_EVENT_UPLOAD_SECRET_ACCESS_KEY: read('langfuse_minio_password'),
    LANGFUSE_S3_MEDIA_UPLOAD_SECRET_ACCESS_KEY: read('langfuse_minio_password'),
    LANGFUSE_INIT_PROJECT_PUBLIC_KEY: read('langfuse_public_key'),
    LANGFUSE_INIT_PROJECT_SECRET_KEY: read('langfuse_secret_key'),
    LANGFUSE_INIT_USER_PASSWORD: read('langfuse_admin_password'),
  },
  'langfuse-clickhouse.env': { CLICKHOUSE_PASSWORD: read('langfuse_clickhouse_password') },
  'langfuse-minio.env': { MINIO_ROOT_PASSWORD: read('langfuse_minio_password') },
  'langfuse-collector.env': {
    LANGFUSE_OTLP_AUTH: Buffer.from(`${read('langfuse_public_key')}:${read('langfuse_secret_key')}`).toString('base64'),
  },
};
for (const [name, vars] of Object.entries(envFiles)) {
  writeFileSync(join(dir, name), Object.entries(vars).map(([k, v]) => `${k}=${v}\n`).join(''), { mode: 0o644 });
  console.log(`wrote     ${name}`);
}
