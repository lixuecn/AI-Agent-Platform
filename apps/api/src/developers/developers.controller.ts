import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import {
  adminReasonBodySchema,
  type DeveloperApplicationPage,
  developerApplySchema,
  developerListQuerySchema,
  type DeveloperMe,
  type DeveloperProfileView,
  developerReviewSchema,
  developerUpdateSchema,
} from '@agent-studio/contracts';
import type { AuthUser } from '../auth/auth.types.js';
import { AdminAction, AdminRead } from '../admin/admin-action.js';
import { CurrentUser } from '../auth/decorators.js';
import { ZodBody, ZodQuery } from '../common/zod-validation.pipe.js';
import { type ApplyInput, DevelopersService, type UpdateInput } from './developers.service.js';

/** 当前用户的开发者申请与资料（06 REQ-002、REQ-003）。 */
@Controller('developers')
export class DevelopersController {
  constructor(private readonly developers: DevelopersService) {}

  @Get('me')
  me(@CurrentUser() user: AuthUser): Promise<DeveloperMe> {
    return this.developers.me(user);
  }

  @Post('me')
  @HttpCode(201)
  apply(
    @CurrentUser() user: AuthUser,
    @ZodBody(developerApplySchema) body: ApplyInput,
  ): Promise<DeveloperProfileView> {
    return this.developers.apply(user, body);
  }

  @Patch('me')
  update(
    @CurrentUser() user: AuthUser,
    @ZodBody(developerUpdateSchema) body: UpdateInput,
  ): Promise<DeveloperProfileView> {
    return this.developers.update(user, body);
  }

  /** 按 ID 读取：本人或审核角色可见，其他人 404（REQ-001.02）。 */
  @Get(':id')
  findOne(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<DeveloperProfileView> {
    return this.developers.findAccessible(id, user);
  }
}

const revokeSchema = adminReasonBodySchema;

/** 开发者审核接口（审核界面见 18）：审核员或管理员可用，每次审核写审计。 */
@Controller('admin/developer-applications')
@AdminRead('review')
export class DeveloperReviewController {
  constructor(private readonly developers: DevelopersService) {}

  @Get()
  list(
    @ZodQuery(developerListQuerySchema) query: z.infer<typeof developerListQuerySchema>,
  ): Promise<DeveloperApplicationPage> {
    return this.developers.list(query);
  }

  @Post(':id/review')
  @HttpCode(200)
  @AdminAction('review', 'developer.review', 'developer_profile', { reasonField: 'note' })
  review(
    @Param('id', new ParseUUIDPipe()) id: string,
    @ZodBody(developerReviewSchema) body: z.infer<typeof developerReviewSchema>,
    @CurrentUser() user: AuthUser,
  ): Promise<DeveloperProfileView> {
    return this.developers.review(id, body.revision, body.decision, body.note, user);
  }

  /** 撤销开发者身份仅限管理员。 */
  @Post(':id/revoke')
  @HttpCode(200)
  @AdminAction('riskControl', 'developer.revoke', 'developer_profile')
  revoke(
    @Param('id', new ParseUUIDPipe()) id: string,
    @ZodBody(revokeSchema) body: z.infer<typeof revokeSchema>,
    @CurrentUser() user: AuthUser,
  ): Promise<DeveloperProfileView> {
    return this.developers.revoke(id, body.reason, user);
  }
}
