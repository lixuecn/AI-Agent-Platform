import { Module } from '@nestjs/common';
import { RateLimiter } from '../common/rate-limiter.js';
import { CredentialsModule } from '../credentials/credentials.module.js';
import { GatewayModule } from '../gateway/gateway.module.js';
import { VerificationModule } from '../verification/verification.module.js';
import { AgentTestsController } from './agent-tests.controller.js';
import { AgentTestsService } from './agent-tests.service.js';

@Module({
  imports: [GatewayModule, VerificationModule, CredentialsModule],
  controllers: [AgentTestsController],
  providers: [AgentTestsService, RateLimiter],
})
export class AgentTestsModule {}
