import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { Role, UserSummary } from '@agent-studio/contracts';
import { api, ApiError, setUnauthenticatedHandler } from '../../lib/api-client';

export const SESSION_KEY = ['session'] as const;

/**
 * 读取会话。传入查询的 signal：显式写入身份时取消在途请求即中止 HTTP；401 只表示未登录，不走全局失效处理
 * （身份变化由 installSessionIdentityWatcher 统一清理缓存）（17 CR G6）
 */
async function fetchSession({ signal }: { signal: AbortSignal }): Promise<UserSummary | null> {
  try {
    return await api.get<UserSummary>('/users/me', { signal, skipAuthExpiry: true });
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return null;
    throw err;
  }
}

/** 当前登录用户；未登录为 null（02 DES-007）。 */
export function useSession() {
  const query = useQuery({
    queryKey: SESSION_KEY,
    queryFn: fetchSession,
    staleTime: 60_000,
    // 回到页面时总是重新校验会话（全局默认关闭聚焦重取）：账号可能已在其他标签页切换（17 CR G5）
    refetchOnWindowFocus: 'always',
  });
  return {
    user: query.data ?? null,
    isLoading: query.isLoading,
    error: query.error,
    refetch: query.refetch,
  };
}

export function hasRole(user: UserSummary | null, role: Role): boolean {
  return !!user?.roles.includes(role);
}

/** 任何接口返回 401 时清空会话缓存，需要登录的页面会由 RequireAuth 跳转登录页。 */
export function installSessionExpiryHandler(queryClient: QueryClient): void {
  setUnauthenticatedHandler(() => {
    // 先取消在途的会话请求：其晚到的旧身份不能把已失效的会话恢复（17 CR 后续事项 F1）
    void queryClient.cancelQueries({ queryKey: SESSION_KEY });
    queryClient.setQueryData(SESSION_KEY, null);
    clearPrivateQueries(queryClient);
  });
}

/**
 * 丢弃所有用户数据缓存（积分、任务列表/详情、工作台等），换账号后不会看到上一个用户的数据。
 * 公开数据（meta.public：市场、能力字典）保留：游客打开页面时 /users/me 的 401 会触发清理，
 * 若移除正在请求的公开查询，页面会一直停在加载中（12）
 */
export function clearPrivateQueries(queryClient: QueryClient): void {
  queryClient.removeQueries({
    predicate: (q) => q.queryKey[0] !== SESSION_KEY[0] && q.meta?.public !== true,
  });
}

/**
 * 写入登录状态。登录身份变化（登录、注册、重置密码后置空）时先清掉上一个身份的用户数据缓存：
 * 这些路径不整页刷新，按用户区分键的查询之外（如任务列表）也不能沿用旧缓存（17 CR S2）。
 */
export function setSessionUser(queryClient: QueryClient, user: UserSummary | null): void {
  // 先取消在途的会话请求（同步回滚到请求前状态并中止 HTTP），旧请求的结果不会覆盖这里写入的身份（17 CR G6）
  void queryClient.cancelQueries({ queryKey: SESSION_KEY });
  const prev = queryClient.getQueryData<UserSummary | null>(SESSION_KEY);
  if ((prev?.id ?? null) !== (user?.id ?? null)) clearPrivateQueries(queryClient);
  queryClient.setQueryData(SESSION_KEY, user);
}

/**
 * 会话身份变化时统一清除用户数据缓存（17 CR S3）。除显式登录/注册/重置密码外，会话也会被重新获取
 * （聚焦、失效重取）：其他标签页切换账号后，/users/me 直接成功返回新用户，不经过 401 也不经过
 * setSessionUser。监听会话查询的数据变化，用户 ID 与上次确认的不同即清除；首次确认会话不清除。
 * 返回取消监听的函数。
 */
export function installSessionIdentityWatcher(queryClient: QueryClient): () => void {
  const initial = queryClient.getQueryData<UserSummary | null>(SESSION_KEY);
  let known: string | null | undefined = initial === undefined ? undefined : (initial?.id ?? null);
  return queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.query.queryKey[0] !== SESSION_KEY[0]) return;
    const data = event.query.state.data as UserSummary | null | undefined;
    if (data === undefined) return;
    const id = data?.id ?? null;
    if (known !== undefined && id !== known) clearPrivateQueries(queryClient);
    known = id;
  });
}

export function useSetSession() {
  const qc = useQueryClient();
  return (user: UserSummary | null) => setSessionUser(qc, user);
}
