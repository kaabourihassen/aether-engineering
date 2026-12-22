import { Inject, Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { RepositoriesService } from './repositories.service.js';

/** IN-75: re-verifies every enabled GitHub repository on an interval (daily by default), with background jobs on. */
@Injectable()
export class ProtectionReverifier implements OnModuleInit, OnApplicationShutdown {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly repositories: RepositoriesService,
  ) {}

  onModuleInit(): void {
    if (!this.config.BACKGROUND_JOBS || !this.config.github) return;
    this.timer = setInterval(() => void this.tick(), this.config.GITHUB_VERIFY_INTERVAL_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.repositories.reverifyAll();
    } finally {
      this.running = false;
    }
  }
}
