import { Avatar, Badge, Card, Flex, Space, Tag, Tooltip, Typography } from 'antd';
import { Link } from 'react-router-dom';
import {
  AGENT_CATEGORY_LABELS,
  AGENT_HEALTH_LABELS,
  type AgentHealthStatus,
  type MarketAgentCard,
  type RatingSummary,
  type SampledValue,
} from '@agent-studio/contracts';

const HEALTH_BADGE: Record<AgentHealthStatus, 'success' | 'warning' | 'error' | 'default'> = {
  HEALTHY: 'success',
  DEGRADED: 'warning',
  OFFLINE: 'error',
  UNKNOWN: 'default',
};

export function HealthTag({ status }: { status: AgentHealthStatus }) {
  return <Badge status={HEALTH_BADGE[status]} text={AGENT_HEALTH_LABELS[status]} />;
}

export function priceText(p: MarketAgentCard['price']) {
  return p.mode === 'free' ? '免费' : `${p.credits} 积分 / 次`;
}

export const modeText = (m: MarketAgentCard['executionMode']) => (m === 'sync' ? '同步' : '异步');

/** 评分：样本不足不展示数值（PRD FR-06）。 */
/** 评分：附样本数与统计窗口（PRD FR-15）；样本不足不显示数值（16 REQ-006） */
export function ratingText(r: RatingSummary) {
  return r.trusted && r.value !== null
    ? `${r.value.toFixed(1)} 分（近 ${r.windowDays} 天 ${r.sampleCount} 条）`
    : `暂无可信评分（近 ${r.windowDays} 天 ${r.sampleCount} 条）`;
}

export function successText(r: SampledValue) {
  return r.trusted && r.value !== null
    ? `${Math.round(r.value * 100)}%（${r.sampleCount} 次）`
    : '样本不足';
}

export function p50Text(ms: number | null) {
  return ms === null ? '暂无历史数据' : `约 ${Math.max(1, Math.round(ms / 1000))} 秒`;
}

export function AgentAvatar({ name, size = 44 }: { name: string; size?: number }) {
  return (
    <Avatar size={size} style={{ background: '#6c5ce7', flexShrink: 0 }}>
      {[...name][0] ?? 'A'}
    </Avatar>
  );
}

/** 市场卡片（12 REQ-001.02）：只展示公开字段。 */
export function AgentCard({ agent }: { agent: MarketAgentCard }) {
  return (
    <Link
      to={`/agents/${agent.id}`}
      aria-label={agent.name}
      style={{ display: 'block', height: '100%' }}
    >
      <Card
        hoverable
        className="glass"
        data-testid="agent-card"
        style={{ height: '100%' }}
        styles={{ body: { padding: 20 } }}
      >
        <Flex gap={12} align="flex-start">
          <AgentAvatar name={agent.name} />
          <Flex vertical style={{ minWidth: 0, flex: 1 }}>
            <Typography.Text strong ellipsis style={{ fontSize: 16 }}>
              {agent.name}
            </Typography.Text>
            <Typography.Text type="secondary" ellipsis style={{ fontSize: 12 }}>
              {agent.developerName} · {AGENT_CATEGORY_LABELS[agent.category]}
            </Typography.Text>
          </Flex>
          <Typography.Text strong style={{ whiteSpace: 'nowrap' }}>
            {priceText(agent.price)}
          </Typography.Text>
        </Flex>
        <Typography.Paragraph
          type="secondary"
          ellipsis={{ rows: 2 }}
          style={{ margin: '12px 0 10px', minHeight: 44 }}
        >
          {agent.summary}
        </Typography.Paragraph>
        <Space size={[4, 6]} wrap style={{ marginBottom: 10 }}>
          {agent.capabilities.map((c) => (
            <Tag key={c.id} color="purple">
              {c.name}
            </Tag>
          ))}
          <Tag>{modeText(agent.executionMode)}</Tag>
        </Space>
        <Flex wrap gap="4px 16px" style={{ fontSize: 12 }}>
          <HealthTag status={agent.health} />
          {!agent.callable && <Typography.Text type="danger">离线，暂不可调用</Typography.Text>}
          <Typography.Text type="secondary">评分：{ratingText(agent.rating)}</Typography.Text>
          <Typography.Text type="secondary">
            成功率：{successText(agent.successRate)}
          </Typography.Text>
          <Tooltip title="历史统计，非保证">
            <Typography.Text type="secondary">预计耗时：{p50Text(agent.p50Ms)}</Typography.Text>
          </Tooltip>
        </Flex>
      </Card>
    </Link>
  );
}
