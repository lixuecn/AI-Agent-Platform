import { Button, Card, DatePicker, Flex, Select, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AGENT_INVOCATION_STATUSES,
  type AgentInvocationStatus,
  type DeveloperInvocationView,
} from '@agent-studio/contracts';
import { Empty, ErrorState } from '../../components/state';
import { INVOCATION_STATUS_LABELS } from '../../features/jobs/labels';
import { useDeveloperInvocations, useMyAgents } from '../../features/registry/api';
import { isoRange, parseDayRange, withDayRange } from '../../lib/day-range';
import { usePageTitle } from '../../lib/use-page-title';

const STATUS_COLORS: Partial<Record<AgentInvocationStatus, string>> = {
  SUCCEEDED: 'green',
  FAILED: 'red',
  UNKNOWN: 'orange',
  SENT: 'blue',
  ACCEPTED: 'blue',
  RETRY_WAIT: 'gold',
};

/** 服务方可见的状态（未外发的 PREPARED 不会出现在调用记录中） */
const VISIBLE_STATUSES: readonly AgentInvocationStatus[] = AGENT_INVOCATION_STATUSES.filter(
  (s) => s !== 'PREPARED',
);

const duration = (ms: number | null) =>
  ms === null ? '—' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;

const columns: ColumnsType<DeveloperInvocationView> = [
  {
    title: '时间',
    dataIndex: 'createdAt',
    width: 170,
    render: (t: string) => dayjs(t).format('YYYY-MM-DD HH:mm:ss'),
  },
  {
    title: '服务',
    dataIndex: 'agentName',
    render: (name: string, i) => (
      <Link to={`/developer/agents/${i.agentId}/monitor`}>
        {name} · v{i.version}
      </Link>
    ),
  },
  {
    title: '状态',
    dataIndex: 'status',
    width: 100,
    render: (s: AgentInvocationStatus) => (
      <Tag color={STATUS_COLORS[s]}>{INVOCATION_STATUS_LABELS[s]}</Tag>
    ),
  },
  { title: '尝试次数', dataIndex: 'attemptCount', width: 90, align: 'right' },
  {
    title: '耗时',
    dataIndex: 'durationMs',
    width: 100,
    align: 'right',
    render: (v: number | null) => duration(v),
  },
  { title: '错误码', dataIndex: 'errorCode', render: (c: string | null) => c ?? '—' },
  {
    title: '调用 ID',
    dataIndex: 'id',
    width: 120,
    render: (id: string) => (
      <Typography.Text copyable={{ text: id }} type="secondary">
        {id.slice(0, 8)}
      </Typography.Text>
    ),
  },
];

/**
 * 调用记录（10 REQ-004.02，PRD §6 /developer/invocations）：平台对本人服务的调用摘要。
 * 不显示任务输入、输出与用户身份（PRD 隐私边界）。
 */
export function Invocations() {
  usePageTitle('调用记录');
  const [params, setParams] = useSearchParams();
  const agentId = params.get('agentId') ?? undefined;
  const rawStatus = params.get('status');
  const status = VISIBLE_STATUSES.includes(rawStatus as AgentInvocationStatus)
    ? (rawStatus as AgentInvocationStatus)
    : undefined;
  const agents = useMyAgents();
  const range = parseDayRange(params);
  const q = useDeveloperInvocations({ agentId, status, ...isoRange(range) });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const total = q.data?.pages[0]?.total;
  const setFilter = (key: 'agentId' | 'status', value: string | undefined) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );

  return (
    <Flex vertical gap={16}>
      <Flex vertical gap={4}>
        <Typography.Title level={3} style={{ margin: 0 }}>
          调用记录
        </Typography.Title>
        <Typography.Text type="secondary">
          只显示调用摘要，不含任务输入、输出与用户身份。成功率等统计见各服务的监控页。
        </Typography.Text>
      </Flex>
      <Card className="glass">
        <Flex gap={12} wrap style={{ marginBottom: 16 }}>
          <Select<string>
            allowClear
            placeholder="全部服务"
            style={{ width: 220 }}
            value={agentId}
            onChange={(v) => setFilter('agentId', v)}
            aria-label="服务筛选"
            loading={agents.isLoading}
            options={(agents.data ?? []).map((a) => ({ value: a.id, label: a.name }))}
          />
          <Select<AgentInvocationStatus>
            allowClear
            placeholder="全部状态"
            style={{ width: 160 }}
            value={status}
            onChange={(v) => setFilter('status', v)}
            aria-label="状态筛选"
            options={VISIBLE_STATUSES.map((s) => ({
              value: s,
              label: INVOCATION_STATUS_LABELS[s],
            }))}
          />
          <DatePicker.RangePicker
            aria-label="调用日期范围"
            value={range}
            onChange={(v) => setParams((prev) => withDayRange(prev, v), { replace: true })}
          />
          {total !== undefined && (
            <Typography.Text
              type="secondary"
              style={{ alignSelf: 'center' }}
              data-testid="invocations-total"
            >
              共 {total} 条
            </Typography.Text>
          )}
        </Flex>
        {q.error ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <>
            <Table<DeveloperInvocationView>
              rowKey="id"
              columns={columns}
              dataSource={items}
              loading={q.isLoading}
              pagination={false}
              locale={{ emptyText: <Empty description="暂无调用记录" /> }}
              scroll={{ x: 820 }}
              data-testid="invocations-table"
            />
            {q.hasNextPage && (
              <Flex justify="center" style={{ marginTop: 16 }}>
                <Button loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
                  加载更多
                </Button>
              </Flex>
            )}
          </>
        )}
      </Card>
    </Flex>
  );
}
