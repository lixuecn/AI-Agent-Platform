import { Module } from '@nestjs/common';
import { RewardsController } from './rewards.controller.js';
import { RewardsService } from './rewards.service.js';

@Module({
  controllers: [RewardsController],
  providers: [RewardsService],
  // 18：管理端查询开发者奖励流水
  exports: [RewardsService],
})
export class RewardsModule {}
