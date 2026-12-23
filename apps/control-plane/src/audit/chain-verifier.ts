import { Inject, Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { scrub } from '../common/redaction.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { AuditService, type AuditVerification } from './audit.service.js';

/**
 * Doc 13 TH12 (IN-120): verifies the audit hash chain on an interval (daily by default, with background jobs on).
 * Each run is itself an audit event (`audit.chain_verified`); a broken chain is also an error log
 * (`audit.chain_broken`). A failing run is logged and the next one runs as scheduled.
 */
@Injectable()
export class AuditChainVerifier implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(AuditChainVerifier.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    if (!this.config.BACKGROUND_JOBS) return;
    this.timer = setInterval(() => void this.tick(), this.config.AUDIT_VERIFY_INTERVAL_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One verification; undefined when one is already running or it failed (logged). */
  async tick(): Promise<AuditVerification | undefined> {
    if (this.running) return undefined;
    this.running = true;
    try {
      const result = await this.audit.verify();
      await this.audit.record({
        actor: { type: 'system', component: 'audit-verifier' },
        action: 'audit.chain_verified',
        data: { ...result },
      });
      if (!result.ok) this.logger.error(`audit.chain_broken: the hash chain breaks at seq ${result.firstBrokenSeq} (${result.checked} rows verified before it)`);
      return result;
    } catch (err) {
      this.logger.error(`audit.verify_failed: ${scrub(err instanceof Error ? err.message : String(err))}`);
      return undefined;
    } finally {
      this.running = false;
    }
  }
}
