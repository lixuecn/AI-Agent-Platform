import { Controller, Get } from '@nestjs/common';
import {
  type DeveloperInvocationListView,
  type DeveloperInvocationQuery,
  developerInvocationQuerySchema,
} from '@agent-studio/contracts';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, Roles } from '../auth/decorators.js';
import { ZodQuery } from '../common/zod-validation.pipe.js';
import { InvocationsQueryService } from './invocations-query.service.js';

/** 开发者调用记录（10 REQ-004.02）。 */
@Controller('developer/invocations')
@Roles('DEVELOPER')
export class InvocationsController {
  constructor(private readonly invocations: InvocationsQueryService) {}

  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @ZodQuery(developerInvocationQuerySchema) query: DeveloperInvocationQuery,
  ): Promise<DeveloperInvocationListView> {
    return this.invocations.list(user.id, query);
  }
}
