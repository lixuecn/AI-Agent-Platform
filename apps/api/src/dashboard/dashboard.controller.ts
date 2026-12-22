import { Controller, Get } from '@nestjs/common';
import {
  type DashboardStats,
  type DashboardStatsQuery,
  dashboardStatsQuerySchema,
} from '@agent-studio/contracts';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators.js';
import { ZodQuery } from '../common/zod-validation.pipe.js';
import { DashboardService } from './dashboard.service.js';

/** `GET /dashboard/stats`（17 DES-001）：登录即可访问，视图权限由服务按角色判定（无权限 403）。 */
@Controller('dashboard')
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  @Get('stats')
  stats(
    @CurrentUser() user: AuthUser,
    @ZodQuery(dashboardStatsQuerySchema) query: DashboardStatsQuery,
  ): Promise<DashboardStats> {
    return this.dashboard.stats(user, query);
  }
}
