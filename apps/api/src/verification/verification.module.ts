import { Module } from '@nestjs/common';
import { RateLimiter } from '../common/rate-limiter.js';
import { ENV, type Env } from '../config/env.js';
import { FileStubOwnershipProbe, OwnershipProbe, SystemOwnershipProbe } from './ownership-probe.js';
import { VerificationController } from './verification.controller.js';
import { VerificationService } from './verification.service.js';

@Module({
  controllers: [VerificationController],
  providers: [
    VerificationService,
    RateLimiter,
    {
      provide: OwnershipProbe,
      inject: [ENV],
      // 桩只在非生产环境可用（env.ts 已禁止生产配置 VERIFICATION_STUB_FILE）
      useFactory: (env: Env) =>
        env.VERIFICATION_STUB_FILE && env.NODE_ENV !== 'production'
          ? new FileStubOwnershipProbe(env.VERIFICATION_STUB_FILE)
          : new SystemOwnershipProbe(),
    },
  ],
  exports: [VerificationService],
})
export class VerificationModule {}
