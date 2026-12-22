import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { assertContract } from '@aether/contracts';
import { Auth } from '../auth/auth.types.js';
import { WorkspacesService } from './workspaces.service.js';

/** Executor-facing reconciliation (doc 11 §9): the workspace states it compares with, and what it found. */
@Controller('internal/v1/workspaces')
export class ReconciliationController {
  constructor(private readonly workspaces: WorkspacesService) {}

  @Get()
  @Auth({ service: ['executor'] })
  async states() {
    return assertContract('WorkspaceStateList', { items: await this.workspaces.states() });
  }

  @Post('reconciliation')
  @Auth({ service: ['executor'] })
  @HttpCode(204)
  async report(@Body() body: unknown) {
    await this.workspaces.applyReport(assertContract('ReconciliationReport', body));
  }
}
