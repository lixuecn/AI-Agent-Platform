import { Module } from '@nestjs/common';
import { RateLimiter } from '../common/rate-limiter.js';
import { SafeHttpClient } from '@agent-studio/agent-gateway';
import { ENV, type Env } from '../config/env.js';
import { GatewayModule } from '../gateway/gateway.module.js';
import { FileStubOwnershipProbe, OwnershipProbe, SystemOwnershipProbe } from './ownership-probe.js';
import { VerificationController } from './verification.controller.js';
import { VerificationService } from './verification.service.js';

@Module({
  imports: [GatewayModule],
  controllers: [VerificationController],
  providers: [
    VerificationService,
    RateLimiter,
    {
      provide: OwnershipProbe,
      inject: [ENV, SafeHttpClient],
      // 桩只在非生产环境可用（env.ts 已禁止生产配置 VERIFICATION_STUB_FILE）
      useFactory: (env: Env, client: SafeHttpClient) =>
        env.VERIFICATION_STUB_FILE && env.NODE_ENV !== 'production'
          ? new FileStubOwnershipProbe(env.VERIFICATION_STUB_FILE)
          : new SystemOwnershipProbe({ client }),
    },
  ],
  exports: [VerificationService],
})
export class VerificationModule {}
