import { type Query, useQuery } from '@tanstack/react-query';
import type { DashboardStats, DashboardView } from '@agent-studio/contracts';
import { api } from '../../lib/api-client';
import { useSession } from '../auth/session';
import { qs } from '../credits/api';

export const DASHBOARD_KEY = ['dashboard'] as const;

/**
 * 工作台统计（17 REQ-001 … 003）。查询键含用户 ID（CR S1：换账号不能看到上一个用户的缓存）；
 * 切换日期范围时只沿用同一用户、同一视图的上一份数据直到新数据到达。
 */
export function useDashboardStats(view: DashboardView, from: string, to: string) {
  const { user } = useSession();
  const userId = user?.id;
  return useQuery({
    queryKey: [...DASHBOARD_KEY, userId, view, from, to] as const,
    queryFn: () => api.get<DashboardStats>(`/dashboard/stats${qs({ view, from, to })}`),
    enabled: !!userId,
    placeholderData: (
      prev: DashboardStats | undefined,
      prevQuery: Query<DashboardStats, Error, DashboardStats, readonly unknown[]> | undefined,
    ) =>
      prevQuery && prevQuery.queryKey[1] === userId && prevQuery.queryKey[2] === view
        ? prev
        : undefined,
    retry: false,
  });
}
