import { Module } from '@nestjs/common';
import { GovernanceController } from './governance.controller.js';
import { GovernanceService } from './governance.service.js';
import { InvocationsController } from './invocations.controller.js';
import { InvocationsQueryService } from './invocations-query.service.js';

@Module({
  controllers: [GovernanceController, InvocationsController],
  providers: [GovernanceService, InvocationsQueryService],
})
export class GovernanceModule {}
