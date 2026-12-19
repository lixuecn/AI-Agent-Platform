import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { Role, UserSummary } from '@agent-studio/contracts';
import { api, ApiError, setUnauthenticatedHandler } from '../../lib/api-client';

export const SESSION_KEY = ['session'] as const;

async function fetchSession(): Promise<UserSummary | null> {
  try {
    return await api.get<UserSummary>('/users/me');
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return null;
    throw err;
  }
}

/** 当前登录用户；未登录为 null（02 DES-007）。 */
export function useSession() {
  const query = useQuery({ queryKey: SESSION_KEY, queryFn: fetchSession, staleTime: 60_000 });
  return { user: query.data ?? null, isLoading: query.isLoading, error: query.error };
}

export function hasRole(user: UserSummary | null, role: Role): boolean {
  return !!user?.roles.includes(role);
}

/** 任何接口返回 401 时清空会话缓存，需要登录的页面会由 RequireAuth 跳转登录页。 */
export function installSessionExpiryHandler(queryClient: QueryClient): void {
  setUnauthenticatedHandler(() => {
    queryClient.setQueryData(SESSION_KEY, null);
    // 会话失效时丢弃所有用户数据缓存（积分等），换账号登录后不会看到上一个用户的数据
    queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== SESSION_KEY[0] });
  });
}

export function useSetSession() {
  const qc = useQueryClient();
  return (user: UserSummary | null) => qc.setQueryData(SESSION_KEY, user);
}
