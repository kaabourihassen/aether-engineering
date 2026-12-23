import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { z } from 'zod';
import { Auth } from '../auth/auth.types.js';
import { parseBody } from '../common/problem.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';
import { TimelineService } from './timeline.service.js';

const uuid = new ParseUUIDPipe();
const CommunicationsQuery = z.object({ kind: z.enum(['handoff', 'escalation']).optional() });

/** M6b (IN-117): read views of a task's history and a project's agent communication. Every role may read them. */
@Auth('session')
@Controller('api/v1')
export class TimelineController {
  constructor(private readonly timeline: TimelineService) {}

  @Get('tasks/:id/timeline')
  @ApiContract({ summary: 'Merged task history: transitions, runs, handoffs, escalations, PR events, reviews, QA, approvals (oldest first)', response: R.TimelineResponse })
  async ofTask(@Param('id', uuid) id: string) {
    return { items: await this.timeline.forTask(id) };
  }

  @Get('projects/:id/communications')
  @ApiContract({ summary: "The project's agent handoffs and escalations, newest first (at most 200)", query: CommunicationsQuery, response: R.CommunicationsResponse })
  async communications(@Param('id', uuid) id: string, @Query() query: unknown) {
    const { kind } = parseBody(CommunicationsQuery, query);
    return { items: await this.timeline.communications(id, kind) };
  }
}
