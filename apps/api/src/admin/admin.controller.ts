import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import type { z } from 'zod';
import {
  adminAdjustSchema,
  adminAlertAckSchema,
  adminAlertQuerySchema,
  adminAuditQuerySchema,
  adminCaseHandleSchema,
  adminHealthQuerySchema,
  adminInvocationQuerySchema,
  adminLedgerQuerySchema,
  adminReasonBodySchema,
  adminReverseSchema,
  adminReviewHideSchema,
  adminRewardLedgerQuerySchema,
  adminRunQuerySchema,
  adminUserQuerySchema,
  type CreditLedgerQuery,
  type DeveloperRewardsQuery,
  reconcileSchema,
} from '@agent-studio/contracts';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators.js';
import { ZodBody, ZodQuery } from '../common/zod-validation.pipe.js';
import { CreditsService } from '../credits/credits.service.js';
import { RewardsService } from '../rewards/rewards.service.js';
import { UserAdminService } from '../users/user-admin.service.js';
import { AdminAction, AdminRead } from './admin-action.js';
import { AdminOpsService } from './admin-ops.service.js';
import { AdminRunsService } from './admin-runs.service.js';
import { AdminUsersService } from './admin-users.service.js';

const uuid = new ParseUUIDPipe();

/** 18 DES-002 用户（ADMIN）。 */
@Controller('admin/users')
@AdminRead('users')
export class AdminUsersController {
  constructor(
    private readonly users: AdminUsersService,
    private readonly userAdmin: UserAdminService,
  ) {}

  @Get()
  list(@ZodQuery(adminUserQuerySchema) q: z.infer<typeof adminUserQuerySchema>) {
    return this.users.list(q);
  }

  @Get(':id')
  @AdminAction('users', 'user.detail', 'user', { read: true })
  detail(@Param('id', uuid) id: string) {
    return this.users.detail(id);
  }

  @Post(':id/disable')
  @HttpCode(204)
  @AdminAction('users', 'user.disable', 'user')
  disable(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodBody(adminReasonBodySchema) body: z.infer<typeof adminReasonBodySchema>,
  ): Promise<void> {
    return this.userAdmin.disableUser(id, user.id, body.reason);
  }

  @Post(':id/enable')
  @HttpCode(204)
  @AdminAction('users', 'user.enable', 'user')
  enable(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodBody(adminReasonBodySchema) body: z.infer<typeof adminReasonBodySchema>,
  ): Promise<void> {
    return this.userAdmin.enableUser(id, user.id, body.reason);
  }
}

/** 18 DES-003 执行查询与受控取消（ADMIN、OPERATOR）。 */
@Controller('admin/runs')
@AdminRead('operations')
export class AdminRunsController {
  constructor(private readonly runs: AdminRunsService) {}

  @Get()
  list(@ZodQuery(adminRunQuerySchema) q: z.infer<typeof adminRunQuerySchema>) {
    return this.runs.list(q);
  }

  @Get(':id')
  @AdminAction('operations', 'run.detail', 'run', { read: true })
  detail(@Param('id', uuid) id: string) {
    return this.runs.detail(id);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @AdminAction('operations', 'run.cancel', 'run')
  cancel(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodBody(adminReasonBodySchema) body: z.infer<typeof adminReasonBodySchema>,
  ) {
    return this.runs.cancel(user, id, body.reason);
  }
}

/** 18 DES-003 调用列表与未知结果核对（ADMIN、OPERATOR）。 */
@Controller('admin/invocations')
@AdminRead('operations')
export class AdminInvocationsController {
  constructor(private readonly runs: AdminRunsService) {}

  @Get()
  list(@ZodQuery(adminInvocationQuerySchema) q: z.infer<typeof adminInvocationQuerySchema>) {
    return this.runs.invocations(q);
  }

  @Post(':id/reconcile')
  @HttpCode(200)
  @AdminAction('operations', 'invocation.reconcile', 'agent_invocation')
  reconcile(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodBody(reconcileSchema) body: z.infer<typeof reconcileSchema>,
  ) {
    return this.runs.reconcile(user, id, body);
  }
}

/** 18 DES-003 健康总览（ADMIN、OPERATOR）。 */
@Controller('admin/health')
@AdminRead('operations')
export class AdminHealthController {
  constructor(private readonly runs: AdminRunsService) {}

  @Get()
  list(@ZodQuery(adminHealthQuerySchema) q: z.infer<typeof adminHealthQuerySchema>) {
    return this.runs.health(q);
  }
}

/** 18 DES-004 积分与奖励（ADMIN）。 */
@Controller('admin')
@AdminRead('credits')
export class AdminCreditsController {
  constructor(
    private readonly credits: CreditsService,
    private readonly rewards: RewardsService,
    private readonly ops: AdminOpsService,
  ) {}

  @Get('credits/ledger')
  @AdminAction('credits', 'credits.ledger', 'credit_account', { read: true })
  ledger(@ZodQuery(adminLedgerQuerySchema) q: z.infer<typeof adminLedgerQuerySchema>) {
    return this.credits.ledger(q.userId, {
      page: q.page,
      pageSize: q.pageSize,
    } as CreditLedgerQuery);
  }

  @Get('rewards/ledger')
  @AdminAction('credits', 'rewards.ledger', 'reward_account', { read: true })
  rewardLedger(
    @ZodQuery(adminRewardLedgerQuerySchema) q: z.infer<typeof adminRewardLedgerQuerySchema>,
  ) {
    return this.rewards.list(q.developerId, {
      page: q.page,
      pageSize: q.pageSize,
    } as DeveloperRewardsQuery);
  }

  @Post('credits/adjust')
  @HttpCode(200)
  @AdminAction('credits', 'credits.adjust', 'credit_account', { resourceFrom: { body: 'userId' } })
  async adjust(
    @CurrentUser() user: AuthUser,
    @ZodBody(adminAdjustSchema) body: z.infer<typeof adminAdjustSchema>,
  ) {
    const { ledger: row, created } = await this.credits.adjust({ ...body, actorId: user.id });
    return {
      id: row.id,
      userId: row.userId,
      deltaAvailable: row.deltaAvailable,
      businessKey: row.businessKey,
      createdAt: row.createdAt.toISOString(),
      replayed: !created,
    };
  }

  @Post('credits/reverse')
  @HttpCode(200)
  @AdminAction('credits', 'credits.reverse', 'credit_ledger', {
    resourceFrom: { body: 'ledgerId' },
  })
  reverse(
    @CurrentUser() user: AuthUser,
    @ZodBody(adminReverseSchema) body: z.infer<typeof adminReverseSchema>,
  ) {
    return this.ops.reverse(user, body.ledgerId, body.reason);
  }

  @Get('credits/reconcile')
  reconcile() {
    return this.ops.reconcile();
  }
}

/** 18 DES-004 人工处理与评价举报（ADMIN）。 */
@Controller('admin')
@AdminRead('cases')
export class AdminCasesController {
  constructor(private readonly ops: AdminOpsService) {}

  @Get('manual-cases')
  manualQueue() {
    return this.ops.manualQueue();
  }

  @Post('manual-cases/:id/handle')
  @HttpCode(200)
  @AdminAction('cases', 'review_case.handle', 'review_case')
  handle(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodBody(adminCaseHandleSchema) body: z.infer<typeof adminCaseHandleSchema>,
  ) {
    return this.ops.handleCase(user, id, body.action, body.reason);
  }

  @Get('review-reports')
  reports() {
    return this.ops.reports();
  }

  @Post('reviews/:id/hide')
  @HttpCode(200)
  @AdminAction('cases', 'review.hide', 'review')
  hide(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodBody(adminReviewHideSchema) body: z.infer<typeof adminReviewHideSchema>,
  ) {
    return this.ops.setReviewStatus(user, id, 'HIDDEN', body.reason);
  }

  @Post('reviews/:id/restore')
  @HttpCode(200)
  @AdminAction('cases', 'review.restore', 'review')
  restore(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodBody(adminReviewHideSchema) body: z.infer<typeof adminReviewHideSchema>,
  ) {
    return this.ops.setReviewStatus(user, id, 'VISIBLE', body.reason);
  }
}

/** 18 DES-004 告警（ADMIN、OPERATOR）。 */
@Controller('admin/alerts')
@AdminRead('operations')
export class AdminAlertsController {
  constructor(private readonly ops: AdminOpsService) {}

  @Get()
  list(@ZodQuery(adminAlertQuerySchema) q: z.infer<typeof adminAlertQuerySchema>) {
    return this.ops.alerts(q);
  }

  @Post('ack')
  @HttpCode(200)
  @AdminAction('operations', 'alert.ack', 'alert', { resourceFrom: { body: 'key' } })
  ack(
    @CurrentUser() user: AuthUser,
    @ZodBody(adminAlertAckSchema) body: z.infer<typeof adminAlertAckSchema>,
  ) {
    return this.ops.ackAlert(user, body.kind, body.key, body.reason);
  }
}

/** 18 DES-004 审计日志查询（ADMIN，只读：没有修改与删除接口）。 */
@Controller('admin/audit-logs')
@AdminRead('audit')
export class AdminAuditController {
  constructor(private readonly ops: AdminOpsService) {}

  @Get()
  @AdminAction('audit', 'audit.query', 'audit_log', { read: true })
  list(@ZodQuery(adminAuditQuerySchema) q: z.infer<typeof adminAuditQuerySchema>) {
    return this.ops.auditLogs(q);
  }
}
