import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import type { Request, Response } from 'express';
import { ErrorCode } from '@agent-studio/contracts';
import { Logger } from 'nestjs-pino';
import { Metrics } from './infra/metrics.js';
import { AppModule } from './app.module.js';
import type { Env } from './config/env.js';
import { resolveRequestId } from './common/request-id.js';
import { rawBodyMiddleware } from './webhooks/raw-body.middleware.js';
import { WEBHOOK_MAX_BODY_BYTES } from './webhooks/webhooks.service.js';

export const API_PREFIX = 'api/v1';

/** 创建并配置应用（main 与集成测试共用）。 */
export async function createApp(env: Env): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(env), {
    bufferLogs: true,
  });
  app.useLogger(app.get(Logger));
  app.setGlobalPrefix(API_PREFIX);
  app.use(app.get(Metrics).observe);
  // 20 签名回调按原始字节验签：在 Nest 的 json 解析器（init 时注册）之前读取请求体
  app.use(`/${API_PREFIX}/webhooks`, rawBodyMiddleware(WEBHOOK_MAX_BODY_BYTES));
  app.use(cookieParser());
  app.enableShutdownHooks();
  // 默认不信任代理头；部署在反向代理后通过 TRUST_PROXY 显式配置层数
  app.set('trust proxy', env.TRUST_PROXY);
  app.disable('x-powered-by');
  if (env.NODE_ENV === 'development') {
    const { openApi } = await import('./openapi.js');
    const document = openApi(env);
    app
      .getHttpAdapter()
      .getInstance()
      .get('/api/v1/docs', (_req: Request, res: Response) => res.json(document));
  }
  await app.init();
  // 前缀外的路径不会进入 Nest 路由，兜底返回统一错误结构
  app
    .getHttpAdapter()
    .getInstance()
    .use((req: Request, res: Response) => {
      const requestId = resolveRequestId(req.headers['x-request-id']);
      res.setHeader('X-Request-Id', requestId);
      res.setHeader('Cache-Control', 'no-store');
      res.status(404).json({ code: ErrorCode.NOT_FOUND, message: '资源不存在', requestId });
    });
  return app;
}
