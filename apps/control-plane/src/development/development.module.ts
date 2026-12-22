import { Module } from '@nestjs/common';
import { RunsModule } from '../runs/runs.module.js';
import { WorkflowModule } from '../workflow/workflow.module.js';
import { WorkspacesModule } from '../workspaces/workspaces.module.js';
import { DevelopmentPolicy } from './development.policy.js';

/** Developer runs (IN-64): activation, T4 on claim, T5 or BLOCKED on completion. */
@Module({ imports: [RunsModule, WorkflowModule, WorkspacesModule], providers: [DevelopmentPolicy], exports: [DevelopmentPolicy] })
export class DevelopmentModule {}
