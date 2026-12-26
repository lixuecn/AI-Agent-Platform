import { Alert, Card, Flex, Statistic, Table, Tag, Typography } from 'antd';
import { Link, useParams } from 'react-router-dom';
import {
  type AgentMetricsHour,
  BREAKER_STATE_LABELS,
  type HealthCheckView,
  HEALTH_POLICY,
  MIN_TRUSTED_SAMPLES,
  type SampledValue,
} from '@agent-studio/contracts';
import { ErrorState, Loading } from '../../../components/state';
import { useAgent, useAgentMonitor } from '../../../features/registry/api';
import { HealthTag } from '../../../features/registry/labels';
import { usePageTitle } from '../../../lib/use-page-title';

const time = (iso: string | null) => (iso ? new Date(iso).toLocaleString('zh-CN') : '—');
const ms = (v: number | null) => (v === null ? '—' : `${v} ms`);
const pct = (v: number | null) => (v === null ? '—' : `${(v * 100).toFixed(1)}%`);

/** 服务监控（10 REQ-004，PRD §6 /developer/agents/:id/monitor）：健康状态与探测历史、当前并发、调用指标。 */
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
        <Card className="soft-card" style={{ minWidth: 260 }} title="熔断">
          <Flex vertical gap={8}>
            <span data-testid="monitor-breaker">
              <Tag
                color={
                  m.breaker.state === 'OPEN'
                    ? 'error'
                    : m.breaker.state === 'HALF_OPEN'
                      ? 'warning'
                      : 'success'
                }
              >
                {BREAKER_STATE_LABELS[m.breaker.state]}
              </Tag>
            </span>
            {m.breaker.state !== 'CLOSED' && m.breaker.reason && (
              <Typography.Text type="danger">{m.breaker.reason}</Typography.Text>
            )}
            {m.breaker.state === 'OPEN' && (
              <Typography.Text type="secondary">
                冷却到：{time(m.breaker.openUntil)}（之后探测健康接口）
              </Typography.Text>
            )}
            {m.breaker.events[0] && (
              <Typography.Text type="secondary">
                最近变化：{time(m.breaker.events[0].createdAt)} · {m.breaker.events[0].reason}
              </Typography.Text>
            )}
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
      <Card
        className="soft-card"
        title="最近 24 小时调用指标"
        extra={<Link to={`/developer/invocations?agentId=${id}`}>查看调用记录</Link>}
      >
        <Typography.Paragraph type="secondary">
          成功率 = 成功 ÷（成功 + 失败 +
          超时）；用户取消与结果不明不计入，结果不明单独显示。样本少于 {MIN_TRUSTED_SAMPLES}{' '}
          次时标记为样本不足。耗时只统计成功调用。
        </Typography.Paragraph>
        <Flex gap={24} wrap data-testid="monitor-metrics">
          <Statistic
            title="成功率"
            value={pct(m.metrics.successRate.value)}
            suffix={
              m.metrics.successRate.trusted ? undefined : (
                <Tag style={{ marginLeft: 8 }}>样本不足</Tag>
              )
            }
            data-testid="monitor-success-rate"
          />
          <Statistic title="调用总数" value={m.metrics.total} />
          <Statistic title="成功" value={m.metrics.succeeded} />
          <Statistic title="失败" value={m.metrics.failed} />
          <Statistic title="超时" value={m.metrics.timedOut} />
          <Statistic title="结果不明" value={m.metrics.unknown} />
          <Statistic title="用户取消" value={m.metrics.cancelled} />
          <Statistic title="进行中" value={m.metrics.inFlight} />
          <Statistic title="P50 耗时" value={ms(m.metrics.p50Ms)} />
          <Statistic title="P95 耗时" value={ms(m.metrics.p95Ms)} />
          <Statistic title="排队 P95" value={ms(m.metrics.queueWaitP95Ms)} />
        </Flex>
        <Table<AgentMetricsHour>
          rowKey="windowStart"
          size="small"
          style={{ marginTop: 16 }}
          dataSource={m.hourly}
          // 默认 24 小时最多 25 段（首尾各一段不足一小时）
          pagination={{ pageSize: 25, hideOnSinglePage: true }}
          locale={{ emptyText: '暂无按小时统计（每 5 分钟汇总一次）' }}
          data-testid="monitor-hourly"
          columns={[
            {
              title: '时段',
              dataIndex: 'windowStart',
              render: (v: string, h) => (
                <>
                  {time(v)} – {new Date(h.windowEnd).toLocaleTimeString('zh-CN')}
                  {h.partial && <Tag style={{ marginLeft: 8 }}>不足一小时</Tag>}
                </>
              ),
            },
            { title: '调用', dataIndex: 'total' },
            { title: '成功', dataIndex: 'succeeded' },
            { title: '失败', dataIndex: 'failed' },
            { title: '超时', dataIndex: 'timedOut' },
            { title: '结果不明', dataIndex: 'unknown' },
            { title: '取消', dataIndex: 'cancelled' },
            {
              title: '成功率',
              dataIndex: 'successRate',
              render: (r: SampledValue) => (
                <>
                  {pct(r.value)}
                  {!r.trusted && <Tag style={{ marginLeft: 8 }}>样本不足</Tag>}
                </>
              ),
            },
            { title: 'P50', dataIndex: 'p50Ms', render: ms },
            { title: 'P95', dataIndex: 'p95Ms', render: ms },
          ]}
        />
      </Card>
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
    </Flex>
  );
}
