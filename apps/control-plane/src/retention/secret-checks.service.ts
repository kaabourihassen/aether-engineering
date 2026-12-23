import { createHash } from 'node:crypto';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db } from '../database/database.module.js';

/** The check value of one secret: sha256 of a labelled copy. infra/backup/secret-check.sh computes the same. */
export function secretCheck(name: string, value: string): string {
  return createHash('sha256').update(`aether-secret-check:v1:${name}:${value}`).digest('hex');
}

/**
 * M7b (IN-121): records, at start, a check value for each secret the stored data depends on (the KEK decrypts stored
 * credentials; the signing keys and service tokens verify what was issued). A backup carries them; restore.sh
 * compares them with the secrets on the target machine before restoring anything. Rotation updates them on the
 * next start.
 */
@Injectable()
export class SecretChecksService implements OnModuleInit {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DB) private readonly db: Db,
  ) {}

  async onModuleInit(): Promise<void> {
    const c = this.config;
    const values: Record<string, string> = {
      kek: c.kek.toString('base64'),
      token_signing_key: c.tokenSigningKeyPem.trim(),
      evidence_signing_key: c.evidenceSigningKey,
      runtime_service_token: c.serviceTokens.agentRuntime,
      executor_service_token: c.serviceTokens.executor,
    };
    for (const [name, value] of Object.entries(values)) {
      await this.db.execute(sql`
        INSERT INTO platform_secret_checks (name, check_sha256) VALUES (${name}, ${secretCheck(name, value)})
        ON CONFLICT (name) DO UPDATE SET check_sha256 = EXCLUDED.check_sha256, updated_at = now()
         WHERE platform_secret_checks.check_sha256 <> EXCLUDED.check_sha256`);
    }
  }
}
