#!/usr/bin/env node
/**
 * Generates the local secrets used by docker compose (infra/compose/secrets/*). Idempotent: existing files are kept
 * unless --force is given (rotating a DB password requires a migration re-run; see docs/runbooks).
 *
 * Directory mode 0700 protects the files from other host users; files are 0644 because Compose bind-mounts them with
 * host permissions and the containers run as non-root users.
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'infra', 'compose', 'secrets');
const force = process.argv.includes('--force');

const generators = {
  db_owner_password: () => randomBytes(24).toString('hex'),
  db_app_password: () => randomBytes(24).toString('hex'),
  redis_password: () => randomBytes(24).toString('hex'),
  kek: () => randomBytes(32).toString('base64'),
  token_signing_key: () => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  runtime_service_token: () => randomBytes(32).toString('base64url'),
  executor_service_token: () => randomBytes(32).toString('base64url'),
};

// Provided by the operator, never generated: created empty if missing and never overwritten, not even with --force.
const placeholders = ['anthropic_api_key'];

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
for (const name of placeholders) {
  const file = join(dir, name);
  if (existsSync(file)) {
    console.log(`keep      ${name}`);
    continue;
  }
  writeFileSync(file, '', { mode: 0o644 });
  console.log(`created   ${name} (empty: paste your API key into ${file} to enable LLM agents)`);
}
