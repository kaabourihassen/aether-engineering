import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { newId, randomToken, sha256 } from '../common/ids.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db, type DbOrTx } from '../database/database.module.js';
import { users, userSessions } from '../database/schema.js';
import type { AuthContext, SessionUser } from './auth.types.js';

const TOUCH_INTERVAL_MS = 60_000;

@Injectable()
export class SessionsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async create(
    tx: DbOrTx,
    userId: string,
    meta: { ip?: string; userAgent?: string; mfaVerified: boolean },
  ): Promise<{ token: string; csrfToken: string; sessionId: string; expiresAt: Date }> {
    const token = randomToken(32);
    const csrfToken = randomToken(32);
    const sessionId = newId();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.config.SESSION_ABSOLUTE_DAYS * 86_400_000);
    await tx.insert(userSessions).values({
      id: sessionId,
      userId,
      tokenHash: sha256(token),
      csrfToken,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent?.slice(0, 500) ?? null,
      mfaVerifiedAt: meta.mfaVerified ? now : null,
      lastSeenAt: now,
      expiresAt,
    });
    return { token, csrfToken, sessionId, expiresAt };
  }

  /** Resolves a session cookie to an auth context; enforces absolute + idle expiry, revocation, disabled users. */
  async authenticate(token: string): Promise<Extract<AuthContext, { kind: 'session' }> | null> {
    const now = new Date();
    const rows = await this.db
      .select({ s: userSessions, u: users })
      .from(userSessions)
      .innerJoin(users, eq(users.id, userSessions.userId))
      .where(and(eq(userSessions.tokenHash, sha256(token)), isNull(userSessions.revokedAt), gt(userSessions.expiresAt, now)))
      .limit(1);
    const row = rows[0];
    if (!row || row.u.disabledAt) return null;
    const idleMs = this.config.SESSION_IDLE_HOURS * 3_600_000;
    if (now.getTime() - row.s.lastSeenAt.getTime() > idleMs) return null;
    if (now.getTime() - row.s.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
      await this.db.update(userSessions).set({ lastSeenAt: now }).where(eq(userSessions.id, row.s.id));
    }
    const user: SessionUser = {
      id: row.u.id,
      email: row.u.email,
      displayName: row.u.displayName,
      role: row.u.role,
      mfaEnabled: row.u.totpEnabledAt !== null,
    };
    return { kind: 'session', user, session: { id: row.s.id, csrfToken: row.s.csrfToken, mfaVerifiedAt: row.s.mfaVerifiedAt } };
  }

  async revoke(tx: DbOrTx, sessionId: string): Promise<void> {
    await tx.update(userSessions).set({ revokedAt: new Date() }).where(eq(userSessions.id, sessionId));
  }
}
