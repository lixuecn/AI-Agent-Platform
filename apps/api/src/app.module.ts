import {
  type DynamicModule,
  type MiddlewareConsumer,
  Module,
  type NestModule,
} from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { AdminModule } from './admin/admin.module.js';
import { AuditModule } from './audit/audit.module.js';
import { AuthModule } from './auth/auth.module.js';
import { AllExceptionsFilter } from './common/errors/all-exceptions.filter.js';
import { createLoggerParams } from './common/logger.js';
import { RequestContextMiddleware } from './common/request-context.js';
import { ENV, type Env } from './config/env.js';
import { CreditsModule } from './credits/credits.module.js';
import { DevelopersModule } from './developers/developers.module.js';
import { DevModule } from './dev/dev.module.js';
import { HealthModule } from './health/health.module.js';
import { InfraModule } from './infra/infra.module.js';
import { MailModule } from './mail/mail.module.js';
import { MarketplaceModule } from './marketplace/marketplace.module.js';
import { JobsModule } from './jobs/jobs.module.js';
import { DeliveryModule } from './delivery/delivery.module.js';
import { WorkflowsModule } from './workflows/workflows.module.js';
import { ReviewsModule } from './reviews/reviews.module.js';
import { DashboardModule } from './dashboard/dashboard.module.js';
import { MatchingModule } from './scheduler/matching/matching.module.js';
import { AgentTestsModule } from './agent-tests/agent-tests.module.js';
import { GovernanceModule } from './governance/governance.module.js';
import { RewardsModule } from './rewards/rewards.module.js';
import { RegistryModule } from './registry/registry.module.js';
import { ToolsModule } from './tools/tools.module.js';
import { StorageModule } from './storage/storage.module.js';
import { UsersModule } from './users/users.module.js';
import { WebhooksModule } from './webhooks/webhooks.module.js';

@Module({})
export class AppModule implements NestModule {
  static forRoot(env: Env): DynamicModule {
    return {
      module: AppModule,
      global: true,
      imports: [
        LoggerModule.forRoot(createLoggerParams(env.LOG_LEVEL, env.NODE_ENV === 'development')),
        InfraModule,
        StorageModule,
        MailModule,
        AuditModule,
        AuthModule,
        UsersModule,
        CreditsModule,
        DevelopersModule,
        RegistryModule,
        AgentTestsModule,
        GovernanceModule,
        RewardsModule,
        MarketplaceModule,
        MatchingModule,
        JobsModule,
        DeliveryModule,
        WorkflowsModule,
        ReviewsModule,
        DashboardModule,
        AdminModule,
        ToolsModule,
        WebhooksModule,
        HealthModule,
        ...(env.NODE_ENV === 'production' ? [] : [DevModule]),
      ],
      providers: [
        { provide: ENV, useValue: env },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
      ],
      exports: [ENV],
    };
  }

  /** 把当前请求放入请求上下文（审计日志读取 requestId）。 */
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestContextMiddleware).forRoutes('*path');
  }
}
