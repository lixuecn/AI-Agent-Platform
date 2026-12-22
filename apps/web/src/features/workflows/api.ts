import { useQuery } from '@tanstack/react-query';
import type { WorkflowDetailView, WorkflowSummaryView } from '@agent-studio/contracts';
import { api } from '../../lib/api-client';

export const WORKFLOWS_KEY = ['workflows'] as const;

/** 公开数据：会话失效（401）时不清除（12 坑：meta.public）。 */
const PUBLIC = { public: true } as const;

/** 工作流模板列表（15 REQ-002.03）。 */
export function useWorkflows() {
  return useQuery({
    queryKey: [...WORKFLOWS_KEY, 'list'] as const,
    queryFn: () => api.get<{ items: WorkflowSummaryView[] }>('/workflows'),
    meta: PUBLIC,
  });
}

/** 模板详情：节点、候选数、参考价格。 */
export function useWorkflow(id: string | null | undefined) {
  return useQuery({
    queryKey: [...WORKFLOWS_KEY, 'detail', id] as const,
    queryFn: () => api.get<WorkflowDetailView>(`/workflows/${encodeURIComponent(id!)}`),
    enabled: !!id,
    retry: false,
    meta: PUBLIC,
  });
}
