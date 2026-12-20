import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import {
  type OwnershipView,
  type VerifyRequest,
  verifyRequestSchema,
} from '@agent-studio/contracts';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, Roles } from '../auth/decorators.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { VerificationService } from './verification.service.js';

const uuid = new ParseUUIDPipe();

/** 域名归属验证（08 REQ-001）：只能操作自己的服务，他人的返回 404。 */
@Controller('developer/agents')
@Roles('DEVELOPER')
export class VerificationController {
  constructor(private readonly verification: VerificationService) {}

  @Get(':id/verify')
  status(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string): Promise<OwnershipView> {
    return this.verification.status(user, id);
  }

  /** `{method}` 生成挑战（201）；`{action:"check"}` 执行检查（200，失败 422，挑战过期 410）。 */
  @Post(':id/verify')
  @HttpCode(200)
  verify(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodBody(verifyRequestSchema) body: VerifyRequest,
  ): Promise<OwnershipView> {
    return 'method' in body
      ? this.verification.createChallenge(user, id, body.method)
      : this.verification.check(user, id);
  }
}
