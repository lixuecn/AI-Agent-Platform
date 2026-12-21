import { Module } from '@nestjs/common';
import { MatchingService } from './matching.service.js';

/** 规则匹配（12 REQ-003）：只导出服务，供 13 报价使用。 */
@Module({
  providers: [MatchingService],
  exports: [MatchingService],
})
export class MatchingModule {}
