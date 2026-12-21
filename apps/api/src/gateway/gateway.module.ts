import { Module } from '@nestjs/common';
import { SafeHttpClient } from '@agent-studio/agent-gateway';
import { ENV, type Env } from '../config/env.js';

/**
 * 受控出站客户端（09 REQ-001）：平台所有对外 HTTP（接口测试、归属验证、调用、下载）共用一个实例。
 * 本地开发开关与 07 注册共用 AGENT_ALLOW_INSECURE_ENDPOINTS，生产环境不可开启（env.ts 校验）。
 */
@Module({
  providers: [
    {
      provide: SafeHttpClient,
      inject: [ENV],
      useFactory: (env: Env) =>
        new SafeHttpClient({
          policy: {
            allowInsecure: env.NODE_ENV !== 'production' && env.AGENT_ALLOW_INSECURE_ENDPOINTS,
          },
        }),
    },
  ],
  exports: [SafeHttpClient],
})
export class GatewayModule {}
