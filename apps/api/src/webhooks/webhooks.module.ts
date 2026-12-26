import { Module } from '@nestjs/common';
import { RateLimiter } from '../common/rate-limiter.js';
import { WebhookSecretsController, WebhooksController } from './webhooks.controller.js';
import { WebhooksService } from './webhooks.service.js';

/** 20 Agent 签名回调：回调密钥管理与接收端点。 */
@Module({
  controllers: [WebhooksController, WebhookSecretsController],
  providers: [WebhooksService, RateLimiter],
})
export class WebhooksModule {}
