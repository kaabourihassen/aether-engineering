import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { newId } from '../common/ids.js';
import { ProblemException, problems } from '../common/problem.js';
import { AuditService } from '../audit/audit.service.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db } from '../database/database.module.js';
import { users, userSessions } from '../database/schema.js';
import type { SessionUser } from './auth.types.js';
import { open, seal } from './crypto-box.js';
import { dummyVerify, hashPassword, verifyPassword } from './password.js';
import { RateLimiter } from './rate-limiter.js';
import { SessionsService } from './sessions.service.js';
import { generateTotpSecret, otpauthUri, verifyTotp } from './totp.js';

const TOTP_AAD = (userId: string) => `totp:${userId}`;

export interface LoginResult {
  user: SessionUser;
  session: { token: string; csrfToken: string; expiresAt: Date };
}

const wrongCode = () => new ProblemException(401, 'MFA_REQUIRED', 'Invalid TOTP code', 'Enter the current 6-digit code from your authenticator app');

@Injectable()
export class AuthService {
  private readonly loginLimiter = new RateLimiter(10, 15 * 60_000);
  /** Step-up codes guard sensitive decisions: 5 attempts per user per 15 min, reset on success (TH9). */
  private readonly stepUpLimiter = new RateLimiter(5, 15 * 60_000);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly sessions: SessionsService,
    private readonly audit: AuditService,
  ) {}

  async login(input: { email: string; password: string; totpCode?: string; ip?: string; userAgent?: string }): Promise<LoginResult> {
    const email = input.email.trim().toLowerCase();
    if (!this.loginLimiter.take(`email:${email}`) || !this.loginLimiter.take(`ip:${input.ip ?? 'unknown'}`)) {
      throw new ProblemException(429, 'RATE_LIMITED', 'Too many login attempts', 'Try again later');
    }
    const [user] = await this.db.select().from(users).where(eq(users.email, email)).limit(1);
    const passwordOk = user ? await verifyPassword(user.passwordHash, input.password) : await dummyVerify(input.password);
    if (!user || !passwordOk || user.disabledAt) {
      await this.audit.record({ actor: { type: 'anonymous', ip: input.ip }, action: 'auth.login_failed', data: { email } });
      throw problems.unauthenticated('Invalid email or password');
    }
    const mfaEnabled = user.totpEnabledAt !== null && user.totpSecretEnc !== null;
    if (mfaEnabled) {
      if (!input.totpCode) throw new ProblemException(401, 'MFA_REQUIRED', 'TOTP code required');
      const secret = open(this.config.kek, user.totpSecretEnc!, TOTP_AAD(user.id));
      if (!verifyTotp(secret, input.totpCode)) {
        await this.audit.record({ actor: { type: 'human', userId: user.id }, action: 'auth.mfa_failed' });
        throw problems.unauthenticated('Invalid TOTP code');
      }
    }
    this.loginLimiter.reset(`email:${email}`);
    const session = await this.db.transaction(async (tx) => {
      const s = await this.sessions.create(tx, user.id, { ip: input.ip, userAgent: input.userAgent, mfaVerified: mfaEnabled });
      await this.audit.append(tx, {
        actor: { type: 'human', userId: user.id },
        action: 'auth.login',
        subject: { type: 'session', id: s.sessionId },
        data: { mfa: mfaEnabled },
      });
      return s;
    });
    return {
      user: { id: user.id, email: user.email, displayName: user.displayName, role: user.role, mfaEnabled },
      session,
    };
  }

  async logout(userId: string, sessionId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.sessions.revoke(tx, sessionId);
      await this.audit.append(tx, { actor: { type: 'human', userId }, action: 'auth.logout', subject: { type: 'session', id: sessionId } });
    });
  }

  /**
   * Step-up check for sensitive decisions (doc 13: "step-up TOTP for approvals"): the user must have TOTP enrolled
   * and present a valid code. Attempts are rate limited per user.
   */
  async verifyStepUp(userId: string, code?: string): Promise<true> {
    const [user] = await this.db.select().from(users).where(eq(users.id, userId));
    if (!user || user.disabledAt) throw problems.unauthenticated();
    if (user.totpEnabledAt === null || user.totpSecretEnc === null) {
      throw new ProblemException(401, 'MFA_REQUIRED', 'TOTP required', 'enrol TOTP before deciding this kind of approval');
    }
    if (!code) throw new ProblemException(401, 'MFA_REQUIRED', 'TOTP code required for this decision');
    const key = `stepup:${userId}`;
    if (!this.stepUpLimiter.take(key)) {
      await this.audit.record({ actor: { type: 'human', userId }, action: 'auth.step_up_locked' });
      throw new ProblemException(429, 'RATE_LIMITED', 'Too many TOTP attempts', 'Try again later');
    }
    if (!verifyTotp(open(this.config.kek, user.totpSecretEnc, TOTP_AAD(user.id)), code)) {
      await this.audit.record({ actor: { type: 'human', userId }, action: 'auth.mfa_failed', data: { context: 'step_up' } });
      // IN-138: the session is valid, only the code is wrong: UNAUTHENTICATED would log the dashboard out.
      throw wrongCode();
    }
    this.stepUpLimiter.reset(key);
    return true;
  }

  /** Starts TOTP enrolment: stores a new (not yet enabled) secret and returns it for the authenticator app. */
  async enrollTotp(user: SessionUser): Promise<{ secret: string; otpauthUri: string }> {
    if (user.mfaEnabled) throw problems.conflict('POLICY_DENIED', 'TOTP is already enabled');
    const secret = generateTotpSecret();
    await this.db
      .update(users)
      .set({ totpSecretEnc: seal(this.config.kek, secret, TOTP_AAD(user.id)), updatedAt: new Date() })
      .where(eq(users.id, user.id));
    return { secret, otpauthUri: otpauthUri(secret, user.email) };
  }

  async confirmTotp(user: SessionUser, sessionId: string, code: string): Promise<void> {
    const [row] = await this.db.select().from(users).where(eq(users.id, user.id)).limit(1);
    if (!row?.totpSecretEnc || row.totpEnabledAt) throw problems.conflict('POLICY_DENIED', 'No pending TOTP enrolment');
    if (!verifyTotp(open(this.config.kek, row.totpSecretEnc, TOTP_AAD(user.id)), code)) throw wrongCode();
    await this.db.transaction(async (tx) => {
      const now = new Date();
      await tx.update(users).set({ totpEnabledAt: now, updatedAt: now }).where(eq(users.id, user.id));
      // The enrolling session has just proven possession of the second factor.
      await tx.update(userSessions).set({ mfaVerifiedAt: now }).where(eq(userSessions.id, sessionId));
      await this.audit.append(tx, { actor: { type: 'human', userId: user.id }, action: 'auth.mfa_enabled' });
    });
  }

  /** Bootstrap: creates the first owner. Refuses if an owner already exists. */
  async createOwner(input: { email: string; displayName: string; password: string }): Promise<string> {
    const passwordHash = await hashPassword(input.password);
    return this.db.transaction(async (tx) => {
      const existing = await tx.select({ id: users.id }).from(users).where(eq(users.role, 'owner')).limit(1);
      if (existing.length) throw new Error('An owner already exists');
      const id = newId();
      await tx.insert(users).values({ id, email: input.email.trim().toLowerCase(), displayName: input.displayName, role: 'owner', passwordHash });
      await this.audit.append(tx, { actor: { type: 'system', component: 'cli' }, action: 'user.owner_created', subject: { type: 'user', id } });
      return id;
    });
  }
}
