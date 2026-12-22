import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import {
  ErrorCode,
  type MarketAgentCard,
  type MarketAgentDetail,
  type AgentReviewsQuery,
  agentReviewsQuerySchema,
  type AgentReviewsView,
  type MarketListQuery,
  marketListQuerySchema,
  type MarketListView,
} from '@agent-studio/contracts';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, Public } from '../auth/decorators.js';
import { AppException } from '../common/errors/app-exception.js';
import { ZodQuery } from '../common/zod-validation.pipe.js';
import { MarketplaceService } from './marketplace.service.js';

/** 公开市场（12 REQ-001/002/004）：游客可用；登录用户可在详情中看到自己的私有服务。 */
@Controller()
@Public()
export class MarketplaceController {
  constructor(private readonly market: MarketplaceService) {}

  @Get('agents')
  list(@ZodQuery(marketListQuerySchema) q: MarketListQuery): Promise<MarketListView> {
    return this.market.list(q);
  }

  @Get('agents/:id')
  detail(
    @Param('id', new ParseUUIDPipe({ exceptionFactory: () => notFound() })) id: string,
    @CurrentUser() user: AuthUser | undefined,
  ): Promise<MarketAgentDetail> {
    return this.market.detail(id, user?.id ?? null);
  }

  @Get('agents/:id/reviews')
  reviews(
    @Param('id', new ParseUUIDPipe({ exceptionFactory: () => notFound() })) id: string,
    @CurrentUser() user: AuthUser | undefined,
    @ZodQuery(agentReviewsQuerySchema) q: AgentReviewsQuery,
  ): Promise<AgentReviewsView> {
    return this.market.reviews(id, user?.id ?? null, q);
  }

  @Get('market/featured')
  async featured(): Promise<{ items: MarketAgentCard[] }> {
    return { items: await this.market.featured() };
  }
}

function notFound() {
  return new AppException(ErrorCode.NOT_FOUND, '服务不存在或未公开');
}
