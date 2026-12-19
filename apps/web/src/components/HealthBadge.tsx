import { Badge } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api-client';

interface HealthResponse {
  status: 'ok' | 'degraded';
  checks: Record<string, 'up' | 'down'>;
}

/** 页脚系统状态（01 REQ-004.05），状态同时以文字和颜色表达。 */
export function HealthBadge() {
  const { data, isError, isPending } = useQuery({
    queryKey: ['health'],
    queryFn: () => api.get<HealthResponse>('/health'),
    refetchInterval: 30_000,
    retry: false,
  });
  if (isPending) return <Badge status="processing" text="正在检查服务状态" />;
  if (isError || data?.status !== 'ok') return <Badge status="error" text="服务异常" />;
  return <Badge status="success" text="服务正常" />;
}
