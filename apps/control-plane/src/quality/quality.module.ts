import { Module } from '@nestjs/common';
import { ApprovalsModule } from '../approvals/approvals.module.js';
import { PullRequestsModule } from '../github/pull-requests.module.js';
import { RunsModule } from '../runs/runs.module.js';
import { WorkflowModule } from '../workflow/workflow.module.js';
import { EscalationApprovalPolicy } from './escalation-approval.policy.js';
import { MergeApprovalPolicy } from './merge-approval.policy.js';
import { WorkspacesModule } from '../workspaces/workspaces.module.js';
import { QaPolicy } from './qa.policy.js';
import { QualityReadController } from './quality-read.controller.js';
import { QualityReadService } from './quality-read.service.js';
import { ReviewGate } from './review-gate.js';
import { ReviewPolicy } from './review.policy.js';
import { SecurityFindingsController, SecurityFindingsService } from './security-findings.controller.js';
import { SecurityPolicy } from './security.policy.js';

/** M5 quality control: Code Reviewer runs (M5a), QA (M5b), Security Engineer runs and the review gate (M5c), merge approvals (M5d). */
@Module({
  imports: [RunsModule, WorkflowModule, PullRequestsModule, ApprovalsModule, WorkspacesModule],
  controllers: [SecurityFindingsController, QualityReadController],
  providers: [ReviewPolicy, QaPolicy, SecurityPolicy, ReviewGate, MergeApprovalPolicy, EscalationApprovalPolicy, SecurityFindingsService, QualityReadService],
  exports: [ReviewPolicy, QaPolicy, SecurityPolicy],
})
export class QualityModule {}
