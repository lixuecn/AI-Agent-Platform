import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import type { z } from 'zod';
import {
  reviewQueueQuerySchema,
  type ReviewQueueQuery,
  agentDisableSchema,
  agentEnableSchema,
  agentRejectSchema,
  agentReviewSchema,
  agentRevisionSchema,
  type AgentDetailView,
  type AgentReviewExtras,
  type AgentSummaryView,
  type CapabilityView,
  createAgentSchema,
  updateAgentSchema,
} from '@agent-studio/contracts';
import type { AuthUser } from '../auth/auth.types.js';
import { AdminAction, AdminRead } from '../admin/admin-action.js';
import { CurrentUser, Public, Roles } from '../auth/decorators.js';
import { ZodBody, ZodQuery } from '../common/zod-validation.pipe.js';
import { hostnameOf, VerificationService } from '../verification/verification.service.js';
import { RegistryService } from './registry.service.js';

const uuid = new ParseUUIDPipe();

/** 能力字典（注册表单与 12 市场筛选使用；游客可读，只含公开的名称与说明）。 */
@Controller('capabilities')
export class CapabilitiesController {
  constructor(private readonly registry: RegistryService) {}

  @Get()
  @Public()
  list(): Promise<CapabilityView[]> {
    return this.registry.capabilities();
  }
}

/** 开发者的 Agent 注册与管理（07 REQ-002.04、REQ-003、REQ-005）：只能访问自己的 Agent，他人的返回 404。 */
@Controller('developer/agents')
@Roles('DEVELOPER')
export class DeveloperAgentsController {
  constructor(private readonly registry: RegistryService) {}

  @Get()
  list(@CurrentUser() user: AuthUser): Promise<AgentSummaryView[]> {
    return this.registry.list(user);
  }

  @Post()
  @HttpCode(201)
  create(
    @CurrentUser() user: AuthUser,
    @ZodBody(createAgentSchema) body: z.infer<typeof createAgentSchema>,
  ): Promise<AgentDetailView> {
    return this.registry.create(user, body.draft);
  }

  @Get(':id')
  detail(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string): Promise<AgentDetailView> {
    return this.registry.detail(user, id);
  }

  @Patch(':id')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodBody(updateAgentSchema) body: z.infer<typeof updateAgentSchema>,
  ): Promise<AgentDetailView> {
    return this.registry.update(user, id, body.draftRevision, body.draft);
  }

  @Post(':id/publish')
  @HttpCode(200)
  publish(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodBody(agentRevisionSchema) body: z.infer<typeof agentRevisionSchema>,
  ): Promise<AgentDetailView> {
    return this.registry.submit(user, id, body.draftRevision);
  }

  @Post(':id/pause')
  @HttpCode(200)
  pause(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string): Promise<AgentDetailView> {
    return this.registry.pause(user, id);
  }

  @Post(':id/resume')
  @HttpCode(200)
  resume(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string): Promise<AgentDetailView> {
    return this.registry.resume(user, id);
  }
}

/** Agent 审核与禁用接口（审核界面见 18）：审核员或管理员审核；禁用、解除禁用仅管理员。 */
@Controller('admin/agents')
@AdminRead('review')
export class AgentReviewController {
  constructor(
    private readonly registry: RegistryService,
    private readonly verification: VerificationService,
  ) {}

  @Get('review-queue')
  queue(@ZodQuery(reviewQueueQuerySchema) q: ReviewQueueQuery) {
    return this.registry.reviewQueue(q.cursor, q.limit);
  }

  /** 审核详情：附带同一主机在有效期内被其他开发者验证的人数（多方声明提示，08 REQ-001）。 */
  @Get(':id')
  @AdminAction('review', 'agent.detail', 'agent', { read: true })
  async detail(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
  ): Promise<AgentDetailView & AgentReviewExtras & { otherOwnershipClaims: number }> {
    const detail = await this.registry.detail(user, id, true);
    const host = hostnameOf(detail.draft.executeUrl);
    const developerId = await this.registry.developerOf(id);
    return {
      ...detail,
      // 18：与当前发布版本的差异、最近一次接口测试
      ...(await this.registry.reviewExtras(id)),
      otherOwnershipClaims: host ? await this.verification.otherClaims(host, developerId) : 0,
    };
  }

  @Post(':id/approve')
  @HttpCode(200)
  @AdminAction('review', 'agent.approve', 'agent', { reasonField: 'note' })
  approve(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodBody(agentReviewSchema) body: z.infer<typeof agentReviewSchema>,
  ) {
    return this.registry.approve(id, body, body.note, user);
  }

  @Post(':id/reject')
  @HttpCode(204)
  @AdminAction('review', 'agent.reject', 'agent', { reasonField: 'note' })
  reject(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodBody(agentRejectSchema) body: z.infer<typeof agentRejectSchema>,
  ): Promise<void> {
    return this.registry.reject(id, body, body.note, user);
  }

  @Post(':id/disable')
  @HttpCode(204)
  @AdminAction('riskControl', 'agent.disable', 'agent')
  disable(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodBody(agentDisableSchema) body: z.infer<typeof agentDisableSchema>,
  ): Promise<void> {
    return this.registry.disable(id, body.reason, user);
  }

  @Post(':id/enable')
  @HttpCode(204)
  @AdminAction('riskControl', 'agent.enable', 'agent')
  enable(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodBody(agentEnableSchema) body: z.infer<typeof agentEnableSchema>,
  ): Promise<void> {
    return this.registry.enable(id, user, body.reason);
  }
}
