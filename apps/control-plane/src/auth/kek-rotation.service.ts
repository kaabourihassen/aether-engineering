import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { eq, isNotNull } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db } from '../database/database.module.js';
import { users } from '../database/schema.js';
import { open, seal } from './crypto-box.js';

const TOTP_AAD = (userId: string) => `totp:${userId}`;

/**
 * M7d (IN-123): KEK rotation. Started with `KEK_PREVIOUS`, the control plane re-seals, before it serves anything,
 * every stored secret that opens only with the previous KEK (the TOTP seeds), one row at a time: a start that is
 * interrupted leaves each row readable with one of the two keys, and the next start finishes. A row that opens with
 * neither is counted (`unreadable`) and left as it is.
 */
@Injectable()
export class KekRotationService implements OnModuleInit {
  private readonly logger = new Logger(KekRotationService.name);

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.config.kekPrevious) await this.reseal();
  }

  async reseal(): Promise<{ resealed: number; unreadable: number }> {
    const previous = this.config.kekPrevious;
    if (!previous) return { resealed: 0, unreadable: 0 };
    const current = this.config.kek;
    let resealed = 0;
    let unreadable = 0;
    const rows = await this.db.select({ id: users.id, enc: users.totpSecretEnc }).from(users).where(isNotNull(users.totpSecretEnc));
    for (const row of rows) {
      const aad = TOTP_AAD(row.id);
      if (opens(current, row.enc!, aad)) continue;
      const plain = tryOpen(previous, row.enc!, aad);
      if (plain === undefined) {
        unreadable++;
        continue;
      }
      await this.db.update(users).set({ totpSecretEnc: seal(current, plain, aad) }).where(eq(users.id, row.id));
      resealed++;
    }
    if (resealed > 0 || unreadable > 0) {
      await this.audit.record({ actor: { type: 'system', component: 'kek-rotation' }, action: 'kek.rotated', data: { resealed, unreadable } });
    }
    if (unreadable > 0) this.logger.error(`KEK rotation: ${unreadable} stored secret(s) open with neither the KEK nor KEK_PREVIOUS`);
    else this.logger.log(`KEK rotation: ${resealed} stored secret(s) re-sealed with the current KEK`);
    return { resealed, unreadable };
  }
}

function tryOpen(kek: Buffer, sealed: Buffer, aad: string): string | undefined {
  try {
    return open(kek, sealed, aad);
  } catch {
    return undefined;
  }
}

const opens = (kek: Buffer, sealed: Buffer, aad: string) => tryOpen(kek, sealed, aad) !== undefined;
