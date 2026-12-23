import { Controller, Get, Query } from '@nestjs/common';
import { Auth } from '../auth/auth.types.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';
import { CostsQuery, MetricsService, RangeQuery } from './metrics.service.js';

/** Org overview and spend (doc 09 "Organization & agents", "metrics"; M6a IN-115). */
@Auth('session')
@Controller('api/v1')
export class MetricsController {
  constructor(private readonly metrics: MetricsService) {}

  @Get('overview')
  @ApiContract({ summary: 'Organisation overview', response: R.OverviewResponse })
  overview() {
    return this.metrics.overview();
  }

  @Get('metrics/costs')
  @ApiContract({ summary: 'Spend by day, project, agent or model', query: CostsQuery, response: R.CostMetricsResponse })
  costs(@Query() query: unknown) {
    return this.metrics.costs(query);
  }

  @Get('metrics/quality')
  @ApiContract({ summary: 'Task completion, review rejection and QA failure rates, run time and tokens (M7 AC 4)', query: RangeQuery, response: R.QualityMetricsResponse })
  quality(@Query() query: unknown) {
    return this.metrics.quality(query);
  }

  @Get('metrics/agents')
  @ApiContract({ summary: 'Runs, success rate, duration and cost per agent', query: RangeQuery, response: R.AgentMetricsResponse })
  agents(@Query() query: unknown) {
    return this.metrics.agents(query);
  }
}
