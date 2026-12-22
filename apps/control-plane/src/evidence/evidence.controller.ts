import { Body, Controller, Post, Res } from '@nestjs/common';
import { assertContract } from '@aether/contracts';
import type { Response } from 'express';
import { Auth } from '../auth/auth.types.js';
import { EvidenceService } from './evidence.service.js';

/** Executor-facing evidence API (doc 09 internal): only the executor service token records test runs. */
@Controller('internal/v1/evidence')
export class EvidenceController {
  constructor(private readonly evidence: EvidenceService) {}

  @Post('test-runs')
  @Auth({ service: ['executor'] })
  async testRun(@Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const { id, created } = await this.evidence.recordTestRun(assertContract('TestRunRecord', body));
    res.status(created ? 201 : 200);
    return { id };
  }

  /** M5c (IN-102): a signed scanner run of a security scan. */
  @Post('scanner-runs')
  @Auth({ service: ['executor'] })
  async scannerRun(@Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const { id, created } = await this.evidence.recordScannerRun(assertContract('ScannerRunRecord', body));
    res.status(created ? 201 : 200);
    return { id };
  }
}
