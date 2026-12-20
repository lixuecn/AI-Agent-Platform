import { focusManager, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type {
  DeveloperApplyInput,
  DeveloperMe,
  DeveloperProfileView,
  DeveloperUpdateInput,
} from '@agent-studio/contracts';
import { api } from '../../lib/api-client';
import { SESSION_KEY } from '../auth/session';

export const DEVELOPER_ME_KEY = ['developer', 'me'] as const;

/**
 * 当前用户的开发者资料。缓存按会话用户 ID 隔离：换号后旧账号在途请求的响应只会落到旧账号的缓存，
 * 不会显示给新账号。
 */
export function useDeveloperMe(sessionUserId: string | undefined) {
  const qc = useQueryClient();
  // 回到页面时先重新校验会话（取消在途的旧请求）：账号可能已在其他标签页切换
  useEffect(
    () =>
      focusManager.subscribe((focused) => {
        if (focused) void qc.invalidateQueries({ queryKey: SESSION_KEY });
      }),
    [qc],
  );
  return useQuery({
    queryKey: [...DEVELOPER_ME_KEY, sessionUserId],
    queryFn: () => api.get<DeveloperMe>('/developers/me'),
    enabled: !!sessionUserId,
    // 回到页面时重新读取：审核状态可能已变化
    refetchOnWindowFocus: 'always',
  });
}

function useDeveloperMutation<T>(fn: (v: T) => Promise<DeveloperProfileView>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => qc.invalidateQueries({ queryKey: DEVELOPER_ME_KEY }),
  });
}

export const useApplyDeveloper = () =>
  useDeveloperMutation((v: DeveloperApplyInput) =>
    api.post<DeveloperProfileView>('/developers/me', v),
  );

export const useUpdateDeveloper = () =>
  useDeveloperMutation((v: DeveloperUpdateInput) =>
    api.patch<DeveloperProfileView>('/developers/me', v),
  );

/**
 * 确认开发者中心的数据与页头会话属于同一用户、角色一致。
 * 不一致（审核通过后角色变化，或在其他标签页切换了账号）时重新读取两者，返回 false 期间页面不渲染可编辑表单。
 */
export function useSessionConsistency(
  me: DeveloperMe | undefined,
  session: { id: string; roles: readonly string[] } | null,
): boolean {
  const qc = useQueryClient();
  const key = (roles: readonly string[]) => [...roles].sort().join();
  const consistent =
    !me || !session || (me.userId === session.id && key(me.roles) === key(session.roles));
  const sameUser = !me || !session || me.userId === session.id;
  useEffect(() => {
    if (consistent) return;
    void qc.invalidateQueries({ queryKey: SESSION_KEY });
    if (!sameUser) {
      // 换了账号：丢弃上一个账号的全部数据缓存，再重新读取
      qc.removeQueries({
        predicate: (q) => q.queryKey[0] !== SESSION_KEY[0] && q.queryKey[0] !== 'developer',
      });
      void qc.invalidateQueries({ queryKey: DEVELOPER_ME_KEY });
    }
  }, [consistent, sameUser, qc]);
  // 只是角色变化（同一用户）时页面可以继续显示；换了账号必须等待两者一致
  return sameUser;
}
