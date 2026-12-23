import { Module } from '@nestjs/common';
import { CreditsModule } from '../credits/credits.module.js';
import { JobsModule } from '../jobs/jobs.module.js';
import { ReviewsModule } from '../reviews/reviews.module.js';
import { RewardsModule } from '../rewards/rewards.module.js';
import { UsersModule } from '../users/users.module.js';
import { AdminAuditInterceptor } from './admin-action.js';
import { AdminOpsService } from './admin-ops.service.js';
import { AdminRunsService } from './admin-runs.service.js';
import { AdminUsersService } from './admin-users.service.js';
import {
  AdminAlertsController,
  AdminAuditController,
  AdminCasesController,
  AdminCreditsController,
  AdminHealthController,
  AdminInvocationsController,
  AdminRunsController,
  AdminUsersController,
} from './admin.controller.js';

/** 18 管理后台（基础）：用户、执行与核对、健康、积分、人工处理、举报、告警、审计。 */
@Module({
  imports: [UsersModule, CreditsModule, RewardsModule, JobsModule, ReviewsModule],
  controllers: [
    AdminUsersController,
    AdminRunsController,
    AdminInvocationsController,
    AdminHealthController,
    AdminCreditsController,
    AdminCasesController,
    AdminAlertsController,
    AdminAuditController,
  ],
  providers: [AdminUsersService, AdminRunsService, AdminOpsService, AdminAuditInterceptor],
})
export class AdminModule {}
