import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { z } from 'zod';
import {
  type AcceptanceView,
  type AcceptResultView,
  ErrorCode,
  IDEMPOTENCY_HEADER,
  type JobRatingView,
  type NotificationType,
  type NotificationView,
  type RedoRequest,
  redoRequestSchema,
  type RedoResultView,
  type RejectResultView,
  type ReviewDecisionRequest,
  reviewDecisionSchema,
  ratingSchema,
  reviewReportSchema,
} from '@agent-studio/contracts';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators.js';
import { AppException } from '../common/errors/app-exception.js';
import { ZodValidationPipe } from '../common/zod-validation.pipe.js';
import { PrismaService } from '../infra/prisma.service.js';
import { idempotencyKey } from '../jobs/idempotency.js';
import { AcceptanceService } from './acceptance.service.js';
import { RatingsService } from './ratings.service.js';

const uuid = () =>
  new ParseUUIDPipe({
    exceptionFactory: () => new AppException(ErrorCode.NOT_FOUND, '资源不存在'),
  });

/** 验收、重做与评价（16 REQ-001/003/005，PRD §11.1 /jobs/:id/review）。 */
@Controller('jobs')
export class JobReviewsController {
  constructor(
    private readonly acceptance: AcceptanceService,
    private readonly ratings: RatingsService,
  ) {}

  @Get(':id/acceptance')
  view(@CurrentUser() user: AuthUser, @Param('id', uuid()) id: string): Promise<AcceptanceView> {
    return this.acceptance.view(user.id, id);
  }

  @Post(':id/review')
  @HttpCode(200)
  review(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid()) id: string,
    @Headers(IDEMPOTENCY_HEADER) key: string | undefined,
    @Body(new ZodValidationPipe(reviewDecisionSchema)) body: ReviewDecisionRequest,
  ): Promise<AcceptResultView | RejectResultView> {
    return this.acceptance.decide(user, id, body, idempotencyKey(key));
  }

  @Post(':id/redo')
  @HttpCode(202)
  redo(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid()) id: string,
    @Headers(IDEMPOTENCY_HEADER) key: string | undefined,
    @Body(new ZodValidationPipe(redoRequestSchema)) body: RedoRequest,
  ): Promise<RedoResultView> {
    return this.acceptance.redo(user, id, body, idempotencyKey(key));
  }

  @Get(':id/ratings')
  myRatings(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid()) id: string,
  ): Promise<JobRatingView[]> {
    return this.ratings.jobRatings(user.id, id);
  }

  @Post(':id/ratings')
  @HttpCode(200)
  rate(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid()) id: string,
    @Body(new ZodValidationPipe(ratingSchema)) body: z.output<typeof ratingSchema>,
  ): Promise<JobRatingView> {
    return this.ratings.rate(user, id, body);
  }
}

/** 评价举报（16 REQ-005：P0 只记录） */
@Controller('reviews')
export class ReviewReportsController {
  constructor(private readonly ratings: RatingsService) {}

  @Post(':id/report')
  @HttpCode(204)
  async report(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid()) id: string,
    @Body(new ZodValidationPipe(reviewReportSchema)) body: z.output<typeof reviewReportSchema>,
  ): Promise<void> {
    await this.ratings.report(user, id, body.reason);
  }
}

/** 站内通知（16 REQ-004 最小实现） */
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async list(
    @CurrentUser() user: AuthUser,
  ): Promise<{ items: NotificationView[]; unread: number }> {
    const db = this.prisma.client;
    const [rows, unread] = await Promise.all([
      db.notification.findMany({
        where: { userId: user.id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 50,
      }),
      db.notification.count({ where: { userId: user.id, readAt: null } }),
    ]);
    return {
      unread,
      items: rows.map((n) => ({
        id: n.id,
        type: n.type as NotificationType,
        title: n.title,
        body: n.body,
        jobId: n.jobId,
        readAt: n.readAt?.toISOString() ?? null,
        createdAt: n.createdAt.toISOString(),
      })),
    };
  }

  @Post(':id/read')
  @HttpCode(204)
  async read(@CurrentUser() user: AuthUser, @Param('id', uuid()) id: string): Promise<void> {
    const { count } = await this.prisma.client.notification.updateMany({
      where: { id, userId: user.id, readAt: null },
      data: { readAt: new Date() },
    });
    // 重复标记本人的通知保持幂等，越权与不存在统一 404。
    if (
      !count &&
      !(await this.prisma.client.notification.findFirst({
        where: { id, userId: user.id },
        select: { id: true },
      }))
    )
      throw new AppException(ErrorCode.NOT_FOUND, '资源不存在');
  }
}
