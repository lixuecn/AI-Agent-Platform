import { Tag } from 'antd';
import {
  AGENT_STATUS_LABELS,
  type AgentStatus,
  DRAFT_STATUS_LABELS,
  type DraftStatus,
} from '@agent-studio/contracts';

const STATUS_COLORS: Record<AgentStatus, string> = {
  DRAFT: 'default',
  VERIFYING: 'processing',
  IN_REVIEW: 'processing',
  REJECTED: 'warning',
  PUBLISHED: 'success',
  PAUSED: 'default',
  DISABLED: 'error',
};

/** 发布状态（与健康状态分开显示，07 REQ-007）。 */
export function AgentStatusTag({ status }: { status: AgentStatus }) {
  return (
    <Tag color={STATUS_COLORS[status]} data-testid="agent-status">
      {AGENT_STATUS_LABELS[status]}
    </Tag>
  );
}

export function DraftStatusTag({ status }: { status: DraftStatus }) {
  if (status === 'CLEAN') return null;
  return (
    <Tag color={status === 'REJECTED' ? 'warning' : 'blue'} data-testid="draft-status">
      新版本：{DRAFT_STATUS_LABELS[status]}
    </Tag>
  );
}

const HEALTH_LABELS = {
  UNKNOWN: '未知',
  HEALTHY: '健康',
  DEGRADED: '降级',
  OFFLINE: '离线',
} as const;

export function HealthTag({ health }: { health: keyof typeof HEALTH_LABELS }) {
  return (
    <Tag
      color={
        health === 'HEALTHY'
          ? 'green'
          : health === 'OFFLINE'
            ? 'red'
            : health === 'DEGRADED'
              ? 'orange'
              : 'default'
      }
      data-testid="agent-health"
    >
      健康：{HEALTH_LABELS[health]}
    </Tag>
  );
}
