import { Module } from '@nestjs/common';
import { PullRequestsModule } from '../github/pull-requests.module.js';
import { RunsModule } from '../runs/runs.module.js';
import { WorkflowModule } from '../workflow/workflow.module.js';
import { QaPolicy } from './qa.policy.js';
import { ReviewGate } from './review-gate.js';
import { ReviewPolicy } from './review.policy.js';
import { SecurityPolicy } from './security.policy.js';

/** M5 quality control: Code Reviewer runs (M5a), QA (M5b), Security Engineer runs and the review gate (M5c). */
@Module({
  imports: [RunsModule, WorkflowModule, PullRequestsModule],
  providers: [ReviewPolicy, QaPolicy, SecurityPolicy, ReviewGate],
  exports: [ReviewPolicy, QaPolicy, SecurityPolicy],
})
export class QualityModule {}
