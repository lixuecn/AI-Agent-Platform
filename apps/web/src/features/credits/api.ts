import { type Query, useQuery } from '@tanstack/react-query';
import type {
  CreditAccountSummary,
  CreditLedgerEntry,
  CreditLedgerType,
  CreditUsageGroup,
  Paginated,
  UsageGroupBy,
} from '@agent-studio/contracts';
import { api } from '../../lib/api-client';
import { useSession } from '../auth/session';

export const CREDITS_KEY = ['credits'] as const;

export interface DateRange {
  from?: string;
  to?: string;
}

export function qs(params: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== '') sp.set(k, String(v));
  const s = sp.toString();
  return s ? `?${s}` : '';
}

/** 积分账户概览；未登录时不请求。 */
export function useCreditAccount() {
  const { user } = useSession();
  return useQuery({
    queryKey: [...CREDITS_KEY, 'account', user?.id],
    queryFn: () => api.get<CreditAccountSummary>('/credits/account'),
    enabled: !!user,
    staleTime: 30_000,
  });
}

/**
 * 翻页/筛选时沿用上一份数据避免闪烁，但只限同一用户：缓存键带用户 ID，
 * 换账号登录时绝不展示上一个用户的流水与用量。
 */
export function sameUserPlaceholder<T>(userId: string | undefined) {
  return (prev: T | undefined, prevQuery: Query<T, Error, T, readonly unknown[]> | undefined) =>
    prevQuery && prevQuery.queryKey[2] === userId ? prev : undefined;
}

export function useCreditLedger(params: DateRange & { type?: CreditLedgerType; page: number }) {
  const { user } = useSession();
  return useQuery({
    queryKey: [...CREDITS_KEY, 'ledger', user?.id, params] as const,
    queryFn: () => api.get<Paginated<CreditLedgerEntry>>(`/credits/ledger${qs({ ...params })}`),
    enabled: !!user,
    placeholderData: sameUserPlaceholder<Paginated<CreditLedgerEntry>>(user?.id),
  });
}

export function useCreditUsage(params: DateRange & { groupBy: UsageGroupBy }) {
  const { user } = useSession();
  return useQuery({
    queryKey: [...CREDITS_KEY, 'usage', user?.id, params] as const,
    queryFn: () => api.get<CreditUsageGroup[]>(`/credits/usage${qs({ ...params })}`),
    enabled: !!user,
    placeholderData: sameUserPlaceholder<CreditUsageGroup[]>(user?.id),
  });
}
