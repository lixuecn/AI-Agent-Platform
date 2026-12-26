import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  type RotateWebhookSecretInput,
  rotateWebhookSecretSchema,
  WEBHOOK_HEADERS,
  type WebhookSecretCreated,
  type WebhookSecretView,
} from '@agent-studio/contracts';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, Public, Roles, SkipCsrf, SkipSession } from '../auth/decorators.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { RAW_TOO_LARGE } from './raw-body.middleware.js';
import { type WebhookReceipt, WebhooksService } from './webhooks.service.js';

const header = (req: Request, name: string) => {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
};

/**
 * 外部 Agent 的签名回调入口（20 REQ-002，PRD §8.6、§11.1）：不使用会话与 CSRF，身份完全由签名证明。
 * 请求体由 rawBodyMiddleware 读成原始字节（见 bootstrap）。
 */
@Controller('webhooks')
@Public()
@SkipSession()
@SkipCsrf()
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Post('agent/:agentId')
  @HttpCode(200)
  receive(@Param('agentId') agentId: string, @Req() req: Request): Promise<WebhookReceipt> {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    return this.webhooks.receive(
      agentId,
      {
        eventId: header(req, WEBHOOK_HEADERS.eventId),
        timestamp: header(req, WEBHOOK_HEADERS.timestamp),
        signature: header(req, WEBHOOK_HEADERS.signature),
      },
      raw,
      (req as unknown as Record<symbol, boolean>)[RAW_TOO_LARGE] === true,
    );
  }
}

const uuid = new ParseUUIDPipe();

/** 回调签名密钥（20 REQ-001）：查看只返回掩码；生成/轮换的响应含一次性明文，禁止缓存。 */
@Controller('developer/agents')
@Roles('DEVELOPER')
export class WebhookSecretsController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Get(':id/webhook-secret')
  view(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string): Promise<WebhookSecretView> {
    return this.webhooks.viewSecret(user, id);
  }

  @Post(':id/webhook-secret')
  @HttpCode(201)
  rotate(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodBody(rotateWebhookSecretSchema) body: RotateWebhookSecretInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WebhookSecretCreated> {
    res.setHeader('Cache-Control', 'no-store');
    return this.webhooks.rotateSecret(user, id, body);
  }
}
