import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { z } from 'zod';
import { Auth } from '../auth/auth.types.js';
import { parseBody } from '../common/problem.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';
import { QualityReadService } from './quality-read.service.js';

const uuid = new ParseUUIDPipe();
const SecurityFindingsQuery = z.object({
  status: z.enum(['open', 'fixed', 'false_positive', 'accepted_risk']).optional(),
  severity: z.enum(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']).optional(),
});

/** M6b (IN-117): read views of pull requests, their evidence chain, reviews, QA reports, test runs and security findings. */
@Auth('session')
@Controller('api/v1')
export class QualityReadController {
  constructor(private readonly read: QualityReadService) {}

  @Get('projects/:id/pull-requests')
  @ApiContract({ summary: "The project's pull requests with their review, security and QA status at the head (newest first, at most 100)", response: R.PullRequestListResponse })
  async pullRequests(@Param('id', uuid) id: string) {
    return { items: await this.read.listPullRequests(id) };
  }

  @Get('pull-requests/:id')
  @ApiContract({ summary: 'A pull request with the evidence chain at its current head', response: R.PullRequestDetailResponse })
  pullRequest(@Param('id', uuid) id: string) {
    return this.read.pullRequest(id);
  }

  @Get('pull-requests/:id/reviews')
  @ApiContract({ summary: "The pull request's code and security reviews with their findings (newest first)", response: R.ReviewListResponse })
  async reviews(@Param('id', uuid) id: string) {
    return { items: await this.read.reviews(id) };
  }

  @Get('tasks/:id/qa-reports')
  @ApiContract({ summary: "The task's QA reports with their bug counts (newest first)", response: R.QaReportListResponse })
  async qaReports(@Param('id', uuid) id: string) {
    return { items: await this.read.qaReports(id) };
  }

  @Get('qa-reports/:id')
  @ApiContract({ summary: 'A QA report with its bug reports', response: R.QaReportDetailResponse })
  qaReport(@Param('id', uuid) id: string) {
    return this.read.qaReport(id);
  }

  @Get('test-runs/:id')
  @ApiContract({ summary: "A signed test run's facts and its artifacts' metadata", response: R.TestRunDetailResponse })
  testRun(@Param('id', uuid) id: string) {
    return this.read.testRun(id);
  }

  @Get('projects/:id/security-findings')
  @ApiContract({ summary: "The project's security findings, worst first (at most 200)", query: SecurityFindingsQuery, response: R.ProjectSecurityFindingsResponse })
  async securityFindings(@Param('id', uuid) id: string, @Query() query: unknown) {
    return { items: await this.read.securityFindings(id, parseBody(SecurityFindingsQuery, query)) };
  }
}
