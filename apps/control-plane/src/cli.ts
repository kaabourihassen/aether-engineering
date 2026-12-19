/**
 * Operator CLI (runs inside the control-plane image):
 *   migrate                                  apply SQL migrations as the DB owner; sets the aether_app password
 *   create-owner --email E --name N          create the first owner; password from AETHER_OWNER_PASSWORD or stdin
 *   audit-verify                             recompute the audit hash chain
 */
import 'reflect-metadata';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { AuditService } from './audit/audit.service.js';
import { AuthService } from './auth/auth.service.js';
import { SessionsService } from './auth/sessions.service.js';
import { loadConfig, readSecret } from './config/config.js';
import { createDb, createPool } from './database/database.module.js';
import { migrate } from './database/migrator.js';

const MIGRATIONS_DIR = join(import.meta.dirname, '..', 'migrations');

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case 'migrate': {
      const env = process.env;
      const ownerPassword = readSecret(env, 'DB_OWNER_PASSWORD');
      if (!ownerPassword) throw new Error('DB_OWNER_PASSWORD_FILE is required for migrations');
      const result = await migrate(
        {
          host: env.DB_HOST ?? 'localhost',
          port: Number(env.DB_PORT ?? 5432),
          database: env.DB_NAME ?? 'aether',
          user: env.DB_OWNER_USER ?? 'aether_owner',
          password: ownerPassword,
        },
        MIGRATIONS_DIR,
        { appRolePassword: readSecret(env, 'DB_PASSWORD'), log: (m) => console.log(m) },
      );
      console.log(`migrations: ${result.applied.length} applied, ${result.skipped.length} already applied`);
      return;
    }
    case 'create-owner': {
      const { values } = parseArgs({ args: rest, options: { email: { type: 'string' }, name: { type: 'string' } } });
      if (!values.email || !values.name) throw new Error('Usage: create-owner --email <email> --name <display name>');
      const password = process.env.AETHER_OWNER_PASSWORD ?? (await readStdin());
      const config = loadConfig();
      const pool = createPool(config);
      try {
        const db = createDb(pool);
        const audit = new AuditService(db);
        const auth = new AuthService(db, config, new SessionsService(db, config), audit);
        const id = await auth.createOwner({ email: values.email, displayName: values.name, password });
        console.log(`owner created: ${id}`);
      } finally {
        await pool.end();
      }
      return;
    }
    case 'audit-verify': {
      const config = loadConfig();
      const pool = createPool(config);
      try {
        const result = await new AuditService(createDb(pool)).verify();
        console.log(JSON.stringify(result));
        if (!result.ok) process.exitCode = 2;
      } finally {
        await pool.end();
      }
      return;
    }
    default:
      throw new Error(`Unknown command "${command ?? ''}". Commands: migrate | create-owner | audit-verify`);
  }
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
