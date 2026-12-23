/** 18 管理后台接口（/api/v1/admin/*）。读取结果按 'admin' 前缀缓存，写操作成功后使相关列表失效。 */
import { useEffect } from 'react';
import {
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type {
  AdminAlert,
  AdminAlertKind,
  AdminAuditEntry,
  AdminCaseView,
  AdminHealthRow,
  AdminInvocationOutcome,
  AdminInvocationView,
  AdminManualQueue,
  AdminReconcileDiff,
  AdminReconciliationView,
  AdminReportGroup,
  AdminRunDetail,
  AdminRunSummary,
  AdminUserDetail,
  AdminUserView,
  AgentDetailView,
  AgentReviewExtras,
  AgentSummaryView,
  CreditLedgerEntry,
  CursorPage,
  DeveloperApplicationPage,
  DeveloperProfileView,
  DeveloperRewardsView,
  DeveloperStatus,
  ManualReviewAction,
  Paginated,
  ReconcileResolution,
  Role,
  RunStatus,
  UserStatus,
  UserSummary,
} from '@agent-studio/contracts';
import { api, ApiError } from '../../lib/api-client';
import { SESSION_KEY, useSession } from '../auth/session';

export const ADMIN_KEY = ['admin'] as const;

/** 只保留有值的参数，组装查询字符串 */
export function toQuery(params: Record<string, string | number | boolean | undefined | null>) {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') s.set(k, String(v));
  }
  const q = s.toString();
  return q ? `?${q}` : '';
}

function useCursorList<T>(
  key: string,
  path: string,
  params: Record<string, string | undefined>,
  /** 有进行中的条目时定时刷新（返回毫秒），否则 false */
  poll?: (items: T[]) => number | false,
) {
  return useInfiniteQuery({
    queryKey: [...ADMIN_KEY, key, params],
    queryFn: ({ pageParam }) =>
      api.get<CursorPage<T>>(`${path}${toQuery({ ...params, cursor: pageParam })}`),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: poll
      ? (q) => poll(q.state.data?.pages.flatMap((p) => p.items) ?? [])
      : undefined,
  });
}

/**
 * 写操作：成功后使给定前缀下的管理缓存失效。`affectsCredits` 的操作（调整、冲正、取消、核对、人工处理）
 * 还会改变某个用户的积分账户，同时使个人积分与任务缓存失效：操作对象可能就是当前登录的管理员（CR 第二批 I-04）
 */
function useAdminMutation<V, R>(
  fn: (v: V) => Promise<R>,
  invalidate: string[],
  affectsCredits = false,
) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () =>
      Promise.all([
        ...invalidate.map((k) => qc.invalidateQueries({ queryKey: [...ADMIN_KEY, k] })),
        ...(affectsCredits
          ? [
              qc.invalidateQueries({ queryKey: ['credits'] }),
              qc.invalidateQueries({ queryKey: ['jobs'] }),
            ]
          : []),
      ]),
  });
}

/**
 * 列表翻页时保留上一页避免闪烁；筛选条件（除页码外）变化时不保留，旧条件的行与操作按钮不会显示在新条件下
 * （CR 第二批 S-02 同类）
 */
function keepWhileSameFilter<F extends { page: number }>(f: F) {
  const key = (x: F) => JSON.stringify({ ...x, page: 0 });
  return <T>(prev: T | undefined, prevQuery?: { queryKey: readonly unknown[] }) =>
    prevQuery && key(prevQuery.queryKey[2] as F) === key(f) ? prev : undefined;
}

// ───────────── 用户 ─────────────

export interface AdminUserFilter {
  keyword?: string;
  role?: Role;
  status?: UserStatus;
  page: number;
  pageSize: number;
}
export const useAdminUsers = (f: AdminUserFilter) =>
  useQuery({
    queryKey: [...ADMIN_KEY, 'users', f],
    queryFn: () => api.get<Paginated<AdminUserView>>(`/admin/users${toQuery({ ...f })}`),
    placeholderData: keepWhileSameFilter(f),
  });

export const useAdminUser = (id: string | undefined) =>
  useQuery({
    queryKey: [...ADMIN_KEY, 'users', 'detail', id],
    queryFn: () => api.get<AdminUserDetail>(`/admin/users/${id}`),
    enabled: !!id,
  });

export const useSetUserStatus = () =>
  useAdminMutation(
    (v: { id: string; action: 'disable' | 'enable'; reason: string }) =>
      api.post<void>(`/admin/users/${v.id}/${v.action}`, { reason: v.reason }),
    ['users'],
  );

// ───────────── 开发者审核 ─────────────

export const useDeveloperApplications = (f: {
  status?: DeveloperStatus;
  page: number;
  pageSize: number;
}) =>
  useQuery({
    queryKey: [...ADMIN_KEY, 'developers', f],
    queryFn: () =>
      api.get<DeveloperApplicationPage>(`/admin/developer-applications${toQuery({ ...f })}`),
    placeholderData: keepWhileSameFilter(f),
  });

export const useReviewDeveloper = () =>
  useAdminMutation(
    (v: { id: string; decision: 'APPROVE' | 'REJECT'; revision: number; note: string }) =>
      api.post<DeveloperProfileView>(`/admin/developer-applications/${v.id}/review`, {
        decision: v.decision,
        revision: v.revision,
        note: v.note,
      }),
    ['developers', 'users'],
  );

export const useRevokeDeveloper = () =>
  useAdminMutation(
    (v: { id: string; reason: string }) =>
      api.post<DeveloperProfileView>(`/admin/developer-applications/${v.id}/revoke`, {
        reason: v.reason,
      }),
    ['developers', 'users', 'agents', 'health'],
  );

// ───────────── Agent 审核与处置 ─────────────

export type ReviewQueueItem = AgentSummaryView & {
  developerId: string;
  submittedAt: string;
  draftRevision: number;
  reviewRound: number;
};
export type AdminAgentDetail = AgentDetailView &
  AgentReviewExtras & { otherOwnershipClaims: number };

export const useReviewQueue = () =>
  useCursorList<ReviewQueueItem>('agents', '/admin/agents/review-queue', {});

export const useAdminAgent = (id: string | undefined) =>
  useQuery({
    queryKey: [...ADMIN_KEY, 'agents', 'detail', id],
    queryFn: () => api.get<AdminAgentDetail>(`/admin/agents/${id}`),
    enabled: !!id,
  });

export const useReviewAgent = () =>
  useAdminMutation(
    (v: {
      id: string;
      decision: 'approve' | 'reject';
      draftRevision: number;
      reviewRound: number;
      note: string;
    }) =>
      api.post<unknown>(`/admin/agents/${v.id}/${v.decision}`, {
        draftRevision: v.draftRevision,
        reviewRound: v.reviewRound,
        note: v.note,
      }),
    ['agents', 'health'],
  );

export const useSetAgentDisabled = () =>
  useAdminMutation(
    (v: { id: string; action: 'disable' | 'enable'; reason: string }) =>
      api.post<void>(`/admin/agents/${v.id}/${v.action}`, { reason: v.reason }),
    ['agents', 'health', 'manual'],
  );

// ───────────── 执行查询、取消、未知结果 ─────────────

export interface AdminRunFilter {
  id?: string;
  userId?: string;
  agentId?: string;
  status?: RunStatus;
  from?: string;
  to?: string;
}
export const useAdminRuns = (f: AdminRunFilter) =>
  useCursorList<AdminRunSummary>('runs', '/admin/runs', { ...f });

export const useAdminRun = (id: string | undefined) =>
  useQuery({
    queryKey: [...ADMIN_KEY, 'runs', 'detail', id],
    queryFn: () => api.get<AdminRunDetail>(`/admin/runs/${id}`),
    enabled: !!id,
  });

export const useCancelRun = () =>
  useAdminMutation(
    (v: { id: string; reason: string }) =>
      api.post<unknown>(`/admin/runs/${v.id}/cancel`, { reason: v.reason }),
    ['runs', 'invocations', 'alerts'],
    true,
  );

export type AdminInvocationStatus = 'UNKNOWN' | 'FAILED' | 'SUCCEEDED';
export type { AdminInvocationOutcome };
export const useAdminInvocations = (f: {
  status?: AdminInvocationStatus;
  outcome?: AdminInvocationOutcome;
  from?: string;
  to?: string;
}) =>
  useCursorList<AdminInvocationView>('invocations', '/admin/invocations', { ...f }, (items) =>
    // 判定成功的核对由 Worker 异步向服务方查询：有核对中的条目时每 5 秒刷新，直到生效或不生效
    items.some((i) => i.reconciliation?.status === 'PENDING') ? 5_000 : false,
  );

const RECONCILE_AFFECTS = ['invocations', 'runs', 'alerts', 'manual'];

/**
 * 已提交、仍在核对中（PENDING）的核对：Worker 向服务方查询后才生效（可能退款或结算），
 * 生效时刻晚于提交。按提交人记在管理缓存里，由 {@link useReconcileWatcher} 跟踪（CR 第二批 R2-I01）。
 * 键带用户 ID、写入前核对当前登录的仍是提交人：换号时清缓存拦不住在途提交的回写（CR 第 3 轮 R3-I02）
 */
interface ReconcileWatch {
  invocationId: string;
  reconciliationId: string;
}
const watchKey = (userId: string) => [...ADMIN_KEY, 'reconcile-watch', userId] as const;
const watchStatusKey = (userId: string, reconciliationId: string) =>
  [...ADMIN_KEY, 'reconcile-status', userId, reconciliationId] as const;
const currentUserId = (qc: QueryClient) => qc.getQueryData<UserSummary | null>(SESSION_KEY)?.id;

/** 跟踪查询：确定性错误（400/401/403/404）立即停止；其他错误按退避重试，连续失败上限后停止（R3-I01） */
const WATCH_INTERVAL_MS = 3_000;
const WATCH_MAX_INTERVAL_MS = 30_000;
const WATCH_MAX_FAILURES = 5;
type WatchState = { kind: 'pending'; failures: number } | { kind: 'settled' } | { kind: 'aborted' };
const isPermanent = (e: unknown) =>
  e instanceof ApiError && [400, 401, 403, 404].includes(e.status);

export const useReconcile = () => {
  const qc = useQueryClient();
  const m = useAdminMutation(
    (v: {
      id: string;
      resolution: ReconcileResolution;
      evidence: string;
      externalTaskId?: string;
      reason: string;
    }) => {
      const { id, ...body } = v;
      return api.post<AdminReconciliationView>(`/admin/invocations/${id}/reconcile`, body);
    },
    RECONCILE_AFFECTS,
    true,
  );
  return {
    ...m,
    mutateAsync: async (v: Parameters<typeof m.mutateAsync>[0]) => {
      const submitter = currentUserId(qc);
      const rec = await m.mutateAsync(v);
      // 提交期间换了账号：不为新账号写入跟踪
      if (rec.status === 'PENDING' && submitter && currentUserId(qc) === submitter) {
        const key = watchKey(submitter);
        const list = qc.getQueryData<ReconcileWatch[]>(key) ?? [];
        if (!list.some((w) => w.reconciliationId === rec.id))
          qc.setQueryData<ReconcileWatch[]>(key, [
            ...list,
            { invocationId: v.id, reconciliationId: rec.id },
          ]);
      }
      return rec;
    },
  };
};

/**
 * 跟踪核对生效（挂在管理后台布局上，与当前分区和列表筛选无关：生效后调用可能已不在原筛选结果里）：
 * 按调用 ID 查询，核对离开 PENDING（或被新核对取代、调用不存在）后，或因错误停止跟踪时，
 * 再次使个人积分、任务与相关管理缓存失效（停止跟踪时状态未知，保守刷新）。
 */
export function useReconcileWatcher() {
  const qc = useQueryClient();
  const userId = useSession().user?.id;
  const { data: watch = [] } = useQuery({
    queryKey: watchKey(userId ?? ''),
    queryFn: () => qc.getQueryData<ReconcileWatch[]>(watchKey(userId ?? '')) ?? [],
    staleTime: Infinity,
    enabled: !!userId,
  });
  const results = useQueries({
    queries: watch.map((w) => {
      const key = watchStatusKey(userId!, w.reconciliationId);
      return {
        queryKey: key,
        queryFn: async (): Promise<WatchState> => {
          try {
            const page = await api.get<CursorPage<AdminInvocationView>>(
              `/admin/invocations${toQuery({ id: w.invocationId, limit: 1 })}`,
            );
            const rec = page.items[0]?.reconciliation;
            return !rec || rec.id !== w.reconciliationId || rec.status !== 'PENDING'
              ? { kind: 'settled' }
              : { kind: 'pending', failures: 0 };
          } catch (e) {
            if (isPermanent(e)) return { kind: 'aborted' };
            const prev = qc.getQueryData<WatchState>(key);
            const failures = (prev?.kind === 'pending' ? prev.failures : 0) + 1;
            return failures >= WATCH_MAX_FAILURES
              ? { kind: 'aborted' }
              : { kind: 'pending', failures };
          }
        },
        retry: false,
        refetchInterval: (q: { state: { data?: WatchState } }) => {
          const d = q.state.data;
          if (d && d.kind !== 'pending') return false;
          const failures = d?.failures ?? 0;
          return Math.min(WATCH_INTERVAL_MS * 2 ** failures, WATCH_MAX_INTERVAL_MS);
        },
      };
    }),
  });
  const finished = watch.filter((_, i) => {
    const d = results[i]?.data;
    return d !== undefined && d.kind !== 'pending';
  });
  const finishedKey = finished.map((w) => w.reconciliationId).join(',');
  useEffect(() => {
    if (!finishedKey || !userId) return;
    const done = new Set(finishedKey.split(','));
    qc.setQueryData<ReconcileWatch[]>(watchKey(userId), (list = []) =>
      list.filter((w) => !done.has(w.reconciliationId)),
    );
    for (const id of done) qc.removeQueries({ queryKey: watchStatusKey(userId, id) });
    void Promise.all([
      ...RECONCILE_AFFECTS.map((k) => qc.invalidateQueries({ queryKey: [...ADMIN_KEY, k] })),
      qc.invalidateQueries({ queryKey: ['credits'] }),
      qc.invalidateQueries({ queryKey: ['jobs'] }),
    ]);
  }, [qc, finishedKey, userId]);
}

export type AdminHealthStatus = AdminHealthRow['status'];
export const useAdminHealth = (status: AdminHealthStatus | undefined) =>
  useQuery({
    queryKey: [...ADMIN_KEY, 'health', status],
    queryFn: () => api.get<AdminHealthRow[]>(`/admin/health${toQuery({ status })}`),
  });

// ───────────── 积分 ─────────────

export const useAdminLedger = (userId: string | undefined, page: number, pageSize: number) =>
  useQuery({
    queryKey: [...ADMIN_KEY, 'credits', 'ledger', userId, page, pageSize],
    queryFn: () =>
      api.get<Paginated<CreditLedgerEntry>>(
        `/admin/credits/ledger${toQuery({ userId, page, pageSize })}`,
      ),
    enabled: !!userId,
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[3] === userId ? prev : undefined),
  });

export const useAdminRewardLedger = (
  developerId: string | undefined,
  page: number,
  pageSize: number,
) =>
  useQuery({
    queryKey: [...ADMIN_KEY, 'credits', 'rewards', developerId, page, pageSize],
    queryFn: () =>
      api.get<DeveloperRewardsView>(
        `/admin/rewards/ledger${toQuery({ developerId, page, pageSize })}`,
      ),
    enabled: !!developerId,
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[3] === developerId ? prev : undefined,
  });

export const useCreditReconcile = (enabled: boolean) =>
  useQuery({
    queryKey: [...ADMIN_KEY, 'credits', 'reconcile'],
    queryFn: () => api.get<AdminReconcileDiff[]>('/admin/credits/reconcile'),
    enabled,
  });

export interface AdjustResult {
  id: string;
  userId: string;
  deltaAvailable: number;
  businessKey: string;
  createdAt: string;
  replayed: boolean;
}
export const useAdjustCredits = () =>
  useAdminMutation(
    (v: { userId: string; delta: number; businessKey: string; reason: string }) =>
      api.post<AdjustResult>('/admin/credits/adjust', v),
    ['credits', 'users'],
    true,
  );

export const useReverseCredits = () =>
  useAdminMutation(
    (v: { ledgerId: string; reason: string }) =>
      api.post<{ id: string; userId: string; deltaAvailable: number; replayed: boolean }>(
        '/admin/credits/reverse',
        v,
      ),
    ['credits', 'users'],
    true,
  );

// ───────────── 人工处理与举报 ─────────────

export const useManualQueue = () =>
  useQuery({
    queryKey: [...ADMIN_KEY, 'manual'],
    queryFn: () => api.get<AdminManualQueue>('/admin/manual-cases'),
  });

export const useHandleCase = () =>
  useAdminMutation(
    (v: { id: string; action: ManualReviewAction; reason: string }) =>
      api.post<{ caseId: string; status: string; runId: string | null; replayed: boolean }>(
        `/admin/manual-cases/${v.id}/handle`,
        { action: v.action, reason: v.reason },
      ),
    ['manual', 'runs'],
    true,
  );

export const useReviewReports = () =>
  useQuery({
    queryKey: [...ADMIN_KEY, 'reports'],
    queryFn: () => api.get<AdminReportGroup[]>('/admin/review-reports'),
  });

export const useSetReviewVisibility = () =>
  useAdminMutation(
    (v: { id: string; action: 'hide' | 'restore'; reason: string }) =>
      api.post<unknown>(`/admin/reviews/${v.id}/${v.action}`, { reason: v.reason }),
    ['reports'],
  );

// ───────────── 告警与审计 ─────────────

export const useAdminAlerts = (f: {
  kind?: AdminAlertKind;
  includeAcked: boolean;
  since?: string;
  until?: string;
}) =>
  useQuery({
    queryKey: [...ADMIN_KEY, 'alerts', f],
    queryFn: () =>
      api.get<AdminAlert[]>(
        `/admin/alerts${toQuery({
          kind: f.kind,
          includeAcked: f.includeAcked ? 'true' : 'false',
          since: f.since,
          until: f.until,
        })}`,
      ),
  });

export const useAckAlert = () =>
  useAdminMutation(
    (v: { kind: AdminAlertKind; key: string; reason: string }) =>
      api.post<unknown>('/admin/alerts/ack', v),
    ['alerts'],
  );

export interface AdminAuditFilter {
  actorId?: string;
  action?: string;
  resourceType?: string;
  resourceId?: string;
  from?: string;
  to?: string;
}
export const useAuditLogs = (f: AdminAuditFilter) =>
  useCursorList<AdminAuditEntry>('audit', '/admin/audit-logs', { ...f });

export type { AdminCaseView };
