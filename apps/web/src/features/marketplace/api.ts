import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type {
  MarketAgentCard,
  MarketAgentDetail,
  MarketListView,
  MarketSort,
} from '@agent-studio/contracts';
import { api } from '../../lib/api-client';
import { SESSION_KEY, useSession } from '../auth/session';
import { qs } from '../credits/api';

export const MARKET_KEY = ['market'] as const;

/** 公开数据：会话失效（401）时不清除，见 features/auth/session.ts。 */
const PUBLIC = { public: true } as const;

export interface MarketFilters {
  keyword?: string;
  capabilityId?: string;
  category?: string;
  tags?: string;
  mode?: string;
  sort: MarketSort;
}

/** 市场列表（12 REQ-001）：游标分页，“加载更多”追加下一页。 */
export function useMarketList(f: MarketFilters) {
  return useInfiniteQuery({
    queryKey: [...MARKET_KEY, 'list', f] as const,
    queryFn: ({ pageParam }) =>
      api.get<MarketListView>(`/agents${qs({ ...f, cursor: pageParam ?? undefined })}`),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    placeholderData: keepPreviousData,
    meta: PUBLIC,
  });
}

/**
 * 详情：所有者可看到自己的私有服务。缓存键带用户 ID；会话确认后才请求（会话查询失败时不请求）。
 * 不缓存（gcTime 0）：浏览器 Cookie 与本地会话可能短暂不一致（如另一标签页登录），
 * 私有详情只在当前页面显示，离开后不留在缓存中被再次展示（CR）。
 */
export function useMarketAgent(id: string, enabled = true) {
  const { user, isLoading, error } = useSession();
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: [...MARKET_KEY, 'detail', id, user?.id ?? null] as const,
    queryFn: () => api.get<MarketAgentDetail>(`/agents/${encodeURIComponent(id)}`),
    enabled: enabled && !isLoading && !error,
    retry: false,
    gcTime: 0,
    // 页面打开期间请求中的详情不因其他接口的 401 被移除（否则停在加载中）；离开即丢弃
    meta: PUBLIC,
  });
  return {
    query,
    /** 会话查询失败（非 401）：详情不会请求，页面应显示错误并允许重试会话（CR2） */
    sessionError: error,
    retrySession: () => qc.refetchQueries({ queryKey: SESSION_KEY }),
  };
}

export function useFeatured() {
  return useQuery({
    queryKey: [...MARKET_KEY, 'featured'] as const,
    queryFn: () => api.get<{ items: MarketAgentCard[] }>('/market/featured'),
    meta: PUBLIC,
  });
}
