import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentDetailView, AgentSummaryView, CapabilityView } from '@agent-studio/contracts';
import { api } from '../../lib/api-client';
import { useSession } from '../auth/session';

/** 缓存按会话用户隔离（06 的教训：换号后不显示上一个账号的数据）。 */
function useScope() {
  const { user } = useSession();
  return user?.id;
}

export const REGISTRY_KEY = ['registry'] as const;

export function useCapabilities() {
  return useQuery({
    queryKey: ['capabilities'],
    queryFn: () => api.get<CapabilityView[]>('/capabilities'),
    staleTime: 5 * 60_000,
  });
}

export function useMyAgents() {
  const scope = useScope();
  return useQuery({
    queryKey: [...REGISTRY_KEY, scope, 'list'],
    queryFn: () => api.get<AgentSummaryView[]>('/developer/agents'),
    enabled: !!scope,
  });
}

export function useAgent(id: string) {
  const scope = useScope();
  return useQuery({
    queryKey: [...REGISTRY_KEY, scope, 'agent', id],
    queryFn: () => api.get<AgentDetailView>(`/developer/agents/${id}`),
    enabled: !!scope,
    // 回到标签页时重新读取：发现其他页面的保存、审核结果与前置条件变化
    refetchOnWindowFocus: 'always',
  });
}

/** 写操作成功后用返回的详情更新缓存，并让列表失效。 */
function useAgentMutation<V>(fn: (v: V) => Promise<AgentDetailView>) {
  const qc = useQueryClient();
  const scope = useScope();
  return useMutation({
    mutationFn: fn,
    onSuccess: (agent) => {
      qc.setQueryData([...REGISTRY_KEY, scope, 'agent', agent.id], agent);
      void qc.invalidateQueries({ queryKey: [...REGISTRY_KEY, scope, 'list'] });
    },
  });
}

export const useCreateAgent = () =>
  useAgentMutation((draft: Record<string, unknown>) =>
    api.post<AgentDetailView>('/developer/agents', { draft }),
  );

export const useUpdateAgent = (id: string) =>
  useAgentMutation((v: { draftRevision: number; draft: Record<string, unknown> }) =>
    api.patch<AgentDetailView>(`/developer/agents/${id}`, v),
  );

export const useSubmitAgent = (id: string) =>
  useAgentMutation((draftRevision: number) =>
    api.post<AgentDetailView>(`/developer/agents/${id}/publish`, { draftRevision }),
  );

export const usePauseAgent = (id: string) =>
  useAgentMutation(() => api.post<AgentDetailView>(`/developer/agents/${id}/pause`));

export const useResumeAgent = (id: string) =>
  useAgentMutation(() => api.post<AgentDetailView>(`/developer/agents/${id}/resume`));
