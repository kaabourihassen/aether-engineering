import { Module } from '@nestjs/common';
import { PullRequestsModule } from '../github/pull-requests.module.js';
import { RunsModule } from '../runs/runs.module.js';
import { WorkflowModule } from '../workflow/workflow.module.js';
import { ReviewPolicy } from './review.policy.js';

/** M5 quality control: Code Reviewer runs (M5a); QA and security follow (M5b, M5c). */
@Module({ imports: [RunsModule, WorkflowModule, PullRequestsModule], providers: [ReviewPolicy], exports: [ReviewPolicy] })
export class QualityModule {}
