import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { Auth } from '../auth/auth.types.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';
import { QualityReadService } from './quality-read.service.js';

const uuid = new ParseUUIDPipe();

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
}
