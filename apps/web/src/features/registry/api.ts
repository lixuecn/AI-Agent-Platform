import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef } from 'react';
import type {
  AgentLimitsView,
  AgentMonitorView,
  AgentDetailView,
  AgentTestRecordView,
  AgentSummaryView,
  CapabilityView,
  CredentialView,
  DeveloperInvocationListView,
  DeveloperInvocationQuery,
  OwnershipView,
  RunAgentTestInput,
  VerificationMethod,
  WebhookSecretCreated,
  WebhookSecretView,
} from '@agent-studio/contracts';
import { ApiError, api } from '../../lib/api-client';
import { useSession } from '../auth/session';
import { qs } from '../credits/api';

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
    // 公开字典：会话失效时保留（12 市场游客筛选使用）
    meta: { public: true },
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

// ───────────── 08 归属验证与服务凭据 ─────────────

/** 归属验证状态随草稿执行地址变化：查询键带上草稿版本，保存草稿后自动重新读取。 */
export function useOwnership(id: string, draftRevision: number) {
  const scope = useScope();
  return useQuery({
    queryKey: [...REGISTRY_KEY, scope, 'ownership', id, draftRevision],
    queryFn: () => api.get<OwnershipView>(`/developer/agents/${id}/verify`),
    enabled: !!scope,
  });
}

/** 归属与凭据变化会改变提交前置条件：成功后刷新服务详情。 */
function useAccessMutation<V, R>(
  id: string,
  key: 'ownership' | 'credential',
  fn: (v: V) => Promise<R>,
) {
  const qc = useQueryClient();
  const scope = useScope();
  return useMutation({
    mutationFn: fn,
    onSuccess: (data) => {
      if (key === 'ownership')
        qc.setQueriesData({ queryKey: [...REGISTRY_KEY, scope, 'ownership', id] }, data);
      else qc.setQueryData([...REGISTRY_KEY, scope, 'credential', id], data);
      void qc.invalidateQueries({ queryKey: [...REGISTRY_KEY, scope, 'agent', id] });
    },
    onError: () => {
      // 检查失败会记录最近一次错误：重新读取以显示
      void qc.invalidateQueries({ queryKey: [...REGISTRY_KEY, scope, key, id] });
    },
  });
}

export const useCreateChallenge = (id: string) =>
  useAccessMutation(id, 'ownership', (method: VerificationMethod) =>
    api.post<OwnershipView>(`/developer/agents/${id}/verify`, { method }),
  );

export const useCheckOwnership = (id: string) =>
  useAccessMutation(id, 'ownership', () =>
    api.post<OwnershipView>(`/developer/agents/${id}/verify`, { action: 'check' }),
  );

/** 凭据按执行地址主机绑定：草稿版本变化（可能换了主机）时重新读取。 */
export function useCredential(id: string, draftRevision: number) {
  const scope = useScope();
  return useQuery({
    queryKey: [...REGISTRY_KEY, scope, 'credential', id, draftRevision],
    // 未配置时接口返回空响应体：TanStack Query 不接受 undefined，转为 null
    queryFn: async () =>
      (await api.get<CredentialView | null>(`/developer/agents/${id}/credentials`)) ?? null,
    enabled: !!scope,
  });
}

/**
 * 写入凭据。故意不用 useMutation：mutation 缓存会保留 variables（明文），离线时还会排队稍后重放，
 * 可能在撤销之后把旧凭据写回去。这里直接请求，明文只存在于这次调用；携带 expectedRevision，冲突时刷新。
 */
export function useSaveCredential(id: string) {
  const qc = useQueryClient();
  const scope = useScope();
  return useCallback(
    async (
      secret: string,
      expectedRevision: number,
      expectedHost: string,
    ): Promise<CredentialView> => {
      const credentialKey = [...REGISTRY_KEY, scope, 'credential', id];
      try {
        const view = await api.post<CredentialView>(`/developer/agents/${id}/credentials`, {
          authType: 'bearer',
          secret,
          expectedRevision,
          expectedHost,
        });
        // 不按前缀写入缓存（不同草稿版本可能对应不同主机），统一重新读取
        void qc.invalidateQueries({ queryKey: credentialKey });
        void qc.invalidateQueries({ queryKey: [...REGISTRY_KEY, scope, 'agent', id] });
        return view;
      } catch (err) {
        // 冲突可能是主机已在别处变更：凭据与 Agent 详情一起刷新，页面主机与视图主机保持一致
        if (err instanceof ApiError && err.status === 409) {
          void qc.invalidateQueries({ queryKey: credentialKey });
          void qc.invalidateQueries({ queryKey: [...REGISTRY_KEY, scope, 'agent', id] });
        }
        throw err;
      }
    },
    [qc, scope, id],
  );
}

/** 20 回调签名密钥：只返回掩码与回调地址。 */
export function useWebhookSecret(id: string) {
  const scope = useScope();
  return useQuery({
    queryKey: [...REGISTRY_KEY, scope, 'webhook-secret', id],
    queryFn: () => api.get<WebhookSecretView>(`/developer/agents/${id}/webhook-secret`),
    enabled: !!scope,
  });
}

/**
 * 生成或轮换回调密钥。与凭据写入相同，不用 useMutation：响应里的明文不进入 mutation 缓存，
 * 只交给调用方展示一次。携带当前版本，双击或旧页面不会连续轮换（409 时刷新）。
 */
export function useRotateWebhookSecret(id: string) {
  const qc = useQueryClient();
  const scope = useScope();
  return useCallback(
    async (expectedVersion: number): Promise<WebhookSecretCreated> => {
      const key = [...REGISTRY_KEY, scope, 'webhook-secret', id];
      try {
        return await api.post<WebhookSecretCreated>(`/developer/agents/${id}/webhook-secret`, {
          expectedVersion,
        });
      } finally {
        void qc.invalidateQueries({ queryKey: key });
      }
    },
    [qc, scope, id],
  );
}

/** 撤销携带确认时看到的修订号：晚到或重放的撤销不会销毁之后写入的新凭据（409 时刷新）。 */
export function useRevokeCredential(id: string) {
  const qc = useQueryClient();
  const scope = useScope();
  return useMutation({
    mutationFn: (expectedRevision: number) =>
      api.delete<void>(`/developer/agents/${id}/credentials?expectedRevision=${expectedRevision}`),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: [...REGISTRY_KEY, scope, 'credential', id] });
      void qc.invalidateQueries({ queryKey: [...REGISTRY_KEY, scope, 'agent', id] });
    },
  });
}

/** 07 长任务支持：部署允许的超时上限（注册表单显示与校验）。 */
export function useAgentLimits() {
  const scope = useScope();
  return useQuery({
    queryKey: [...REGISTRY_KEY, scope, 'limits'],
    queryFn: () => api.get<AgentLimitsView>('/developer/agents/limits'),
    enabled: !!scope,
    staleTime: 5 * 60_000,
  });
}

/** 端到端结果在后台等待时的刷新间隔 */
export const AGENT_TEST_PENDING_REFETCH_MS = 5_000;

/**
 * 接口测试记录（09 REQ-004）：最近 10 次。
 * 有端到端仍在等待的记录时每 5 秒刷新；等待结束后刷新 Agent 详情（提交前置条件随之变化）。
 */
export function useAgentTests(id: string) {
  const qc = useQueryClient();
  const scope = useScope();
  const query = useQuery({
    queryKey: [...REGISTRY_KEY, scope, 'tests', id],
    queryFn: () => api.get<AgentTestRecordView[]>(`/developer/agents/${id}/tests`),
    enabled: !!scope,
    refetchInterval: (q) =>
      q.state.data?.some((r) => r.e2eStatus === 'PENDING') ? AGENT_TEST_PENDING_REFETCH_MS : false,
  });
  // 跟踪等待中的记录 ID：任一条结束（不论同时是否有新的等待记录）都刷新 Agent 详情（CR A-02）
  const pendingIds = (query.data ?? [])
    .filter((r) => r.e2eStatus === 'PENDING')
    .map((r) => r.id)
    .join(',');
  const prev = useRef(pendingIds);
  useEffect(() => {
    const now = new Set(pendingIds ? pendingIds.split(',') : []);
    if (prev.current && prev.current.split(',').some((rid) => !now.has(rid)))
      void qc.invalidateQueries({ queryKey: [...REGISTRY_KEY, scope, 'agent', id] });
    prev.current = pendingIds;
  }, [pendingIds, qc, scope, id]);
  return query;
}

/** 运行接口测试：协议测试在请求内完成（最长约 2 分钟），异步端到端在后台继续；完成后刷新记录与提交前置条件。 */
export function useRunAgentTest(id: string) {
  const qc = useQueryClient();
  const scope = useScope();
  return useMutation({
    mutationFn: (input: RunAgentTestInput) =>
      api.post<AgentTestRecordView>(`/developer/agents/${id}/test`, input),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: [...REGISTRY_KEY, scope, 'tests', id] });
      void qc.invalidateQueries({ queryKey: [...REGISTRY_KEY, scope, 'agent', id] });
    },
  });
}

/** 服务监控（10 REQ-004）：健康状态、探测历史、当前并发与调用指标；每 30 秒刷新。 */
export function useAgentMonitor(id: string) {
  const scope = useScope();
  return useQuery({
    queryKey: [...REGISTRY_KEY, scope, 'monitor', id],
    queryFn: () => api.get<AgentMonitorView>(`/developer/agents/${id}/metrics`),
    enabled: !!scope,
    refetchInterval: 30_000,
  });
}

export type InvocationFilters = Partial<
  Pick<DeveloperInvocationQuery, 'agentId' | 'status' | 'from' | 'to'>
>;

/** 调用记录（10 REQ-004.02）：只含摘要字段；游标分页，“加载更多”。 */
export function useDeveloperInvocations(f: InvocationFilters) {
  const scope = useScope();
  return useInfiniteQuery({
    queryKey: [...REGISTRY_KEY, scope, 'invocations', f] as const,
    queryFn: ({ pageParam }) =>
      api.get<DeveloperInvocationListView>(
        `/developer/invocations${qs({ ...f, cursor: pageParam ?? undefined })}`,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: !!scope,
  });
}
