import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type AttachmentView,
  type CreateJobRequest,
  type CreateJobResponse,
  IDEMPOTENCY_HEADER,
  isRunTerminal,
  type JobDetailView,
  type JobListView,
  type JobStatus,
  type QuoteRequest,
  type QuoteView,
  type RunView,
} from '@agent-studio/contracts';
import { api } from '../../lib/api-client';
import { qs } from '../credits/api';

export const JOBS_KEY = ['jobs'] as const;

export interface JobFilters {
  keyword?: string;
  status?: JobStatus;
}

/** 我的任务（13 REQ-014）：游标分页，“加载更多”。 */
export function useJobList(f: JobFilters) {
  return useInfiniteQuery({
    queryKey: [...JOBS_KEY, 'list', f] as const,
    queryFn: ({ pageParam }) =>
      api.get<JobListView>(`/jobs${qs({ ...f, cursor: pageParam ?? undefined })}`),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
  });
}

const ACTIVE: JobStatus[] = ['QUEUED', 'RUNNING'];

/** 任务详情：未结束时每 3 秒刷新（实时推送见 14）。 */
export function useJob(id: string) {
  return useQuery({
    queryKey: [...JOBS_KEY, 'detail', id] as const,
    queryFn: () => api.get<JobDetailView>(`/jobs/${encodeURIComponent(id)}`),
    retry: false,
    refetchInterval: (q) => (q.state.data && ACTIVE.includes(q.state.data.status) ? 3000 : false),
  });
}

export function useRun(id: string | null | undefined) {
  return useQuery({
    queryKey: [...JOBS_KEY, 'run', id] as const,
    queryFn: () => api.get<RunView>(`/runs/${encodeURIComponent(id!)}`),
    enabled: !!id,
    retry: false,
    refetchInterval: (q) => (q.state.data && !isRunTerminal(q.state.data.status) ? 3000 : false),
  });
}

export const requestQuote = (body: QuoteRequest) => api.post<QuoteView>('/jobs/quote', body);
/** 重新执行报价：一次操作一个幂等键（REQ-013），网络重放不会重复创建报价。 */
export const requestRetryQuote = (jobId: string, key: string, budgetCredits?: number) =>
  api.post<QuoteView>(
    `/jobs/${encodeURIComponent(jobId)}/retry`,
    { budgetCredits },
    { headers: { [IDEMPOTENCY_HEADER]: key } },
  );

/** 确认受理：同一报价的重复提交使用同一幂等键（REQ-002.04）。 */
export function useCreateJob() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ body, key }: { body: CreateJobRequest; key: string }) =>
      api.post<CreateJobResponse>('/jobs', body, { headers: { [IDEMPOTENCY_HEADER]: key } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: JOBS_KEY });
      void qc.invalidateQueries({ queryKey: ['credits'] });
    },
  });
}

export function useCancelRun(jobId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (runId: string) =>
      api.post<{ runId: string; status: string }>(`/runs/${encodeURIComponent(runId)}/cancel`, {}),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: [...JOBS_KEY, 'detail', jobId] });
      void qc.invalidateQueries({ queryKey: [...JOBS_KEY, 'run'] });
      void qc.invalidateQueries({ queryKey: [...JOBS_KEY, 'list'] });
      void qc.invalidateQueries({ queryKey: ['credits'] });
    },
  });
}

export function uploadAttachment(file: File) {
  const form = new FormData();
  form.append('file', file);
  return api.post<AttachmentView>('/attachments', form);
}

export const newIdempotencyKey = () =>
  globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
