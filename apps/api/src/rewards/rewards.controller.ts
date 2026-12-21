import { Controller, Get } from '@nestjs/common';
import {
  type DeveloperRewardsQuery,
  developerRewardsQuerySchema,
  type DeveloperRewardsView,
} from '@agent-studio/contracts';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, Roles } from '../auth/decorators.js';
import { ZodQuery } from '../common/zod-validation.pipe.js';
import { RewardsService } from './rewards.service.js';

/** 开发者贡献奖励（11 REQ-004）：只返回当前开发者自己的余额与流水。 */
@Controller('developer/rewards')
@Roles('DEVELOPER')
export class RewardsController {
  constructor(private readonly rewards: RewardsService) {}

  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @ZodQuery(developerRewardsQuerySchema) query: DeveloperRewardsQuery,
  ): Promise<DeveloperRewardsView> {
    return this.rewards.list(user.id, query);
  }
}
