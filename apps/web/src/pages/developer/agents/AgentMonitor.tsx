import { Alert, Card, Flex, Statistic, Table, Tag, Typography } from 'antd';
import { Link, useParams } from 'react-router-dom';
import { type HealthCheckView, HEALTH_POLICY } from '@agent-studio/contracts';
import { ErrorState, Loading } from '../../../components/state';
import { useAgent, useAgentMonitor } from '../../../features/registry/api';
import { HealthTag } from '../../../features/registry/labels';
import { usePageTitle } from '../../../lib/use-page-title';

const time = (iso: string | null) => (iso ? new Date(iso).toLocaleString('zh-CN') : '—');

/** 服务监控（10 REQ-004，PRD §6 /developer/agents/:id/monitor）：健康状态与探测历史、当前并发。 */
export function AgentMonitor() {
  const { id = '' } = useParams();
  const agent = useAgent(id);
  const monitor = useAgentMonitor(id);
  usePageTitle(agent.data ? `${agent.data.name} - 服务监控` : '服务监控');
  if (agent.isLoading || monitor.isLoading) return <Loading />;
  if (!agent.data) return <ErrorState error={agent.error} onRetry={() => void agent.refetch()} />;
  if (!monitor.data)
    return <ErrorState error={monitor.error} onRetry={() => void monitor.refetch()} />;
  const m = monitor.data;
  const unpublished = agent.data.currentVersion === null;
  return (
    <Flex vertical gap={24}>
      <Flex vertical gap={8}>
        <Typography.Title level={2} style={{ margin: 0 }}>
          {agent.data.name} · 服务监控
        </Typography.Title>
        <Link to={`/developer/agents/${id}/settings`}>返回服务配置</Link>
      </Flex>
      {unpublished && (
        <Alert type="info" showIcon message="服务尚未发布：发布后平台每分钟探测一次健康接口。" />
      )}
      <Flex gap={16} wrap>
        <Card className="soft-card" style={{ minWidth: 260 }} title="健康状态">
          <Flex vertical gap={8}>
            <span data-testid="monitor-health">
              <HealthTag health={m.health.status} />
            </span>
            {m.health.reason && (
              <Typography.Text type="danger" data-testid="monitor-health-reason">
                {m.health.reason}
              </Typography.Text>
            )}
            <Typography.Text type="secondary">状态变化：{time(m.health.changedAt)}</Typography.Text>
            <Typography.Text type="secondary">
              下次探测：{time(m.health.nextProbeAt)}
            </Typography.Text>
          </Flex>
        </Card>
        <Card className="soft-card" style={{ minWidth: 260 }} title="当前并发">
          <Flex gap={24}>
            <Statistic
              title="占用 / 上限"
              value={m.concurrency.current}
              suffix={`/ ${m.concurrency.limit ?? '—'}`}
              data-testid="monitor-concurrency"
            />
            <Statistic title="待核对" value={m.concurrency.pendingReconcile} />
          </Flex>
        </Card>
      </Flex>
      <Card className="soft-card" title="最近 24 小时健康探测">
        <Typography.Paragraph type="secondary">
          连续 {HEALTH_POLICY.offlineAfterFailures} 次失败判为离线（停止新的匹配），连续{' '}
          {HEALTH_POLICY.healthyAfterSuccesses}{' '}
          次成功恢复为健康；健康接口正常不代表生成能力正常，真实调用的错误率同样计入。
        </Typography.Paragraph>
        {m.checksTruncated && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 12 }}
            data-testid="monitor-checks-truncated"
            message={`探测记录过多，只显示最近 ${m.checks.length} 条，更早的记录未显示。`}
          />
        )}
        <Table<HealthCheckView>
          rowKey={(c) => c.observedAt + c.latencyMs}
          size="small"
          dataSource={m.checks}
          pagination={{ pageSize: 20 }}
          locale={{ emptyText: '暂无探测记录' }}
          data-testid="monitor-checks"
          columns={[
            { title: '时间', dataIndex: 'observedAt', render: (v: string) => time(v) },
            {
              title: '结果',
              dataIndex: 'ok',
              render: (ok: boolean) => (
                <Tag color={ok ? 'green' : 'red'}>{ok ? '成功' : '失败'}</Tag>
              ),
            },
            { title: '耗时', dataIndex: 'latencyMs', render: (v: number) => `${v} ms` },
            {
              title: '版本',
              dataIndex: 'version',
              render: (v: number | null) => (v ? `v${v}` : '—'),
            },
            {
              title: '探测后状态',
              dataIndex: 'status',
              render: (s: HealthCheckView['status']) => <HealthTag health={s} />,
            },
            { title: '原因', dataIndex: 'reason', render: (r: string | null) => r ?? '—' },
          ]}
        />
      </Card>
      <Typography.Text type="secondary">调用指标与调用记录将在任务调度上线后提供。</Typography.Text>
    </Flex>
  );
}
