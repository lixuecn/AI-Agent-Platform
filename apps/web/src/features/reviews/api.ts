import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type AcceptanceView,
  type AcceptResultView,
  type AgentReviewsView,
  IDEMPOTENCY_HEADER,
  type JobRatingView,
  type NotificationView,
  type RedoResultView,
  type RejectResultView,
  type ReviewDecisionRequest,
} from '@agent-studio/contracts';
import { useSession } from '../auth/session';
import { api } from '../../lib/api-client';
import { qs } from '../credits/api';
import { JOBS_KEY } from '../jobs/api';

const enc = encodeURIComponent;
export const acceptanceKey = (jobId: string) => [...JOBS_KEY, 'acceptance', jobId] as const;
export const ratingsKey = (jobId: string) => [...JOBS_KEY, 'ratings', jobId] as const;
export const NOTIFICATIONS_KEY = ['notifications'] as const;

/** 验收面板数据（16 REQ-007）：待验收金额、交付项、处理单与重做次数 */
/**
 * 待验收期间低频刷新（16 CR I-07）：超期转人工、人工处理（结算、退还、批准重做）发生在别处，
 * 执行已结束后没有实时事件，靠轮询与窗口聚焦同步到已打开的页面。
 */
export function useAcceptance(jobId: string, reviewing: boolean) {
  return useQuery({
    queryKey: acceptanceKey(jobId),
    queryFn: () => api.get<AcceptanceView>(`/jobs/${enc(jobId)}/acceptance`),
    retry: false,
    refetchInterval: reviewing ? 15_000 : false,
    refetchOnWindowFocus: reviewing,
  });
}

/** 验收、拒绝、重做之后刷新任务、验收面板、积分与运行 */
export function useRefresh(jobId: string) {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: [...JOBS_KEY, 'detail', jobId] });
    void qc.invalidateQueries({ queryKey: acceptanceKey(jobId) });
    void qc.invalidateQueries({ queryKey: ratingsKey(jobId) });
    void qc.invalidateQueries({ queryKey: [...JOBS_KEY, 'list'] });
    void qc.invalidateQueries({ queryKey: [...JOBS_KEY, 'run'] });
    void qc.invalidateQueries({ queryKey: ['credits'] });
  };
}

/**
 * 验收面板与任务详情不一致时的同步刷新（CR R4-I01）：只刷新这两项，且不取消进行中的请求
 * （默认 cancelRefetch 会取消慢请求，反复重试时详情可能永远写不进缓存）。
 */
export function useSyncRefresh(jobId: string) {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries(
      { queryKey: [...JOBS_KEY, 'detail', jobId] },
      { cancelRefetch: false },
    );
    void qc.invalidateQueries({ queryKey: acceptanceKey(jobId) }, { cancelRefetch: false });
  };
}

export function useReviewDecision(jobId: string) {
  const refresh = useRefresh(jobId);
  return useMutation({
    mutationFn: ({ body, key }: { body: ReviewDecisionRequest; key: string }) =>
      api.post<AcceptResultView | RejectResultView>(`/jobs/${enc(jobId)}/review`, body, {
        headers: { [IDEMPOTENCY_HEADER]: key },
      }),
    onSettled: refresh,
  });
}

export function useRedo(jobId: string) {
  const refresh = useRefresh(jobId);
  return useMutation({
    mutationFn: ({
      runId,
      heldCredits,
      key,
    }: {
      runId: string;
      heldCredits: number;
      key: string;
    }) =>
      api.post<RedoResultView>(
        `/jobs/${enc(jobId)}/redo`,
        { runId, heldCredits },
        { headers: { [IDEMPOTENCY_HEADER]: key } },
      ),
    onSettled: refresh,
  });
}

export function useJobRatings(jobId: string, enabled: boolean) {
  return useQuery({
    queryKey: ratingsKey(jobId),
    queryFn: () => api.get<JobRatingView[]>(`/jobs/${enc(jobId)}/ratings`),
    enabled,
    retry: false,
  });
}

export function useRate(jobId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { agentId: string; rating: number; comment: string }) =>
      api.post<JobRatingView>(`/jobs/${enc(jobId)}/ratings`, body),
    onSettled: () => void qc.invalidateQueries({ queryKey: ratingsKey(jobId) }),
  });
}

export const reportReview = (reviewId: string, reason: string) =>
  api.post<void>(`/reviews/${enc(reviewId)}/report`, { reason });

/** 公开评价的后续页（第一页随服务详情返回） */
export const fetchAgentReviews = (agentId: string, cursor: string) =>
  api.get<AgentReviewsView>(`/agents/${enc(agentId)}/reviews${qs({ cursor })}`);

/** 通知：缓存键带用户 ID（页头在登录守卫之外，换号时不沿用上一个用户的通知，17 CR A11） */
export function useNotifications(enabled: boolean) {
  const { user } = useSession();
  return useQuery({
    queryKey: [...NOTIFICATIONS_KEY, user?.id] as const,
    queryFn: () => api.get<{ items: NotificationView[]; unread: number }>('/notifications'),
    enabled: enabled && !!user,
    refetchInterval: 60_000,
  });
}

export function useReadNotification() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.post<void>(`/notifications/${enc(id)}/read`, {}),
    onSettled: () => void qc.invalidateQueries({ queryKey: NOTIFICATIONS_KEY }),
  });
}
