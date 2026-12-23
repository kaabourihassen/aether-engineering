import { type DynamicModule, Module, type Type } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { AgentsApiModule } from './agents/agents-api.module.js';
import { MemoryModule } from './memory/memory.module.js';
import { RetentionModule } from './retention/retention.module.js';
import { MetricsModule } from './metrics/metrics.module.js';
import { AgentsModule } from './agents/agents.module.js';
import { ApprovalsModule } from './approvals/approvals.module.js';
import { AuditModule } from './audit/audit.module.js';
import { AuthModule } from './auth/auth.module.js';
import { ProblemFilter } from './common/problem.js';
import type { AppConfig } from './config/config.js';
import { ConfigModule } from './config/config.module.js';
import { DatabaseModule } from './database/database.module.js';
import { DevelopmentModule } from './development/development.module.js';
import { ArtifactsModule } from './artifacts/artifacts.module.js';
import { OperationsModule } from './operations/operations.module.js';
import { EvidenceModule } from './evidence/evidence.module.js';
import { HealthModule } from './health/health.module.js';
import { OutboxModule } from './outbox/outbox.module.js';
import { WorkflowHooksModule } from './workflow/policy-hooks.js';
import { ProjectsModule } from './projects/projects.module.js';
import { GithubModule } from './github/github.module.js';
import { PullRequestsModule } from './github/pull-requests.module.js';
import { QualityModule } from './quality/quality.module.js';
import { RepositoriesModule } from './repositories/repositories.module.js';
import { QueueModule } from './queue/queue.module.js';
import { PlanningModule } from './planning/planning.module.js';
import { SchedulerModule } from './scheduler/scheduler.module.js';
import { RunsModule } from './runs/runs.module.js';
import { TasksModule } from './tasks/tasks.module.js';
import { WorkflowModule } from './workflow/workflow.module.js';
import { loggerParams } from './telemetry/logger.js';
import { OpenApiModule } from './openapi/openapi.module.js';
import { BudgetsModule } from './budgets/budgets.module.js';
import { RealtimeModule } from './realtime/realtime.module.js';
import { collectControllers } from './openapi/openapi.builder.js';

@Module({})
export class AppModule {
  static forRoot(opts: { config?: AppConfig; logDestination?: NodeJS.WritableStream; extraModules?: Type[] } = {}): DynamicModule {
    const configModule = ConfigModule.forRoot(opts.config);
    const level = opts.config?.LOG_LEVEL ?? process.env.LOG_LEVEL ?? 'info';
    const app: DynamicModule = {
      module: AppModule,
      imports: [
        configModule,
        LoggerModule.forRoot(loggerParams(level, opts.logDestination)),
        DatabaseModule,
        QueueModule,
        OutboxModule,
        WorkflowHooksModule,
        AuditModule,
        BudgetsModule,
        AuthModule,
        HealthModule,
        RunsModule,
        PlanningModule,
        SchedulerModule,
        ProjectsModule,
        GithubModule,
        RepositoriesModule,
        TasksModule,
        WorkflowModule,
        ApprovalsModule,
        AgentsModule,
        AgentsApiModule,
        MemoryModule,
        EvidenceModule,
        ArtifactsModule,
        OperationsModule,
        DevelopmentModule,
        PullRequestsModule,
        QualityModule,
        RealtimeModule,
        MetricsModule,
        RetentionModule,
        OpenApiModule.forRoot(() => collectControllers(app)),
        ...(opts.extraModules ?? []),
      ],
      providers: [{ provide: APP_FILTER, useClass: ProblemFilter }],
    };
    return app;
  }
}
