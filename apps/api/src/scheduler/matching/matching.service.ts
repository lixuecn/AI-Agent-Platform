import { Injectable } from '@nestjs/common';
import { ErrorCode, type MatchRequest, type MatchResult } from '@agent-studio/contracts';
import { matchAgents, MatchRequestError } from '@agent-studio/service-governance';
import { AppException } from '../../common/errors/app-exception.js';
import { PrismaService } from '../../infra/prisma.service.js';

/**
 * 规则匹配（12 DES-002）：供 13 报价调用，不暴露 HTTP 接口。
 * 21：匹配核心移到 `@agent-studio/service-governance` 的 matchAgents（Worker 故障切换共用），这里只做错误映射。
 */
@Injectable()
export class MatchingService {
  constructor(private readonly prisma: PrismaService) {}

  async match(raw: MatchRequest): Promise<MatchResult> {
    try {
      return await matchAgents(this.prisma.client, raw);
    } catch (e) {
      if (e instanceof MatchRequestError)
        throw new AppException(ErrorCode.VALIDATION_FAILED, e.message, e.issues);
      throw e;
    }
  }
}
