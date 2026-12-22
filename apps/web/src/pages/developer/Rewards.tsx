import { InfoCircleOutlined } from '@ant-design/icons';
import { Card, Col, DatePicker, Flex, Row, Statistic, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  type DeveloperRewardEntry,
  REWARD_LEDGER_TYPE_LABELS,
  REWARD_REVERSAL_REASON_LABELS,
  type RewardReversalReason,
  REWARDS_PAGE_SIZE,
} from '@agent-studio/contracts';
import { Empty } from '../../components/state/Empty';
import { ErrorState } from '../../components/state/ErrorState';
import { formatCredits, formatDelta } from '../../features/credits/labels';
import { useDeveloperRewards } from '../../features/rewards/api';
import { isoRange, useUrlDayRange } from '../../lib/day-range';
import { usePageTitle } from '../../lib/use-page-title';

const columns: ColumnsType<DeveloperRewardEntry> = [
  {
    title: '时间',
    dataIndex: 'createdAt',
    width: 180,
    render: (v: string) => dayjs(v).format('YYYY-MM-DD HH:mm:ss'),
  },
  {
    title: '类型',
    dataIndex: 'type',
    width: 110,
    render: (t: DeveloperRewardEntry['type']) => (
      <Tag color={t === 'GRANT' ? 'green' : 'orange'}>{REWARD_LEDGER_TYPE_LABELS[t]}</Tag>
    ),
  },
  {
    title: '奖励',
    dataIndex: 'points',
    align: 'right',
    width: 110,
    render: (n: number) => (
      <span style={{ color: n > 0 ? '#16a34a' : '#dc2626', fontWeight: 500 }}>
        {formatDelta(n)}
      </span>
    ),
  },
  {
    title: '来源服务',
    key: 'agent',
    render: (_, r) =>
      r.agentId ? (
        <Link to={`/developer/agents/${r.agentId}/settings`}>
          {r.agentName ?? r.agentId.slice(0, 8)}
          {r.version ? ` · v${r.version}` : ''}
        </Link>
      ) : (
        '—'
      ),
  },
  {
    title: '服务费',
    dataIndex: 'serviceCredits',
    align: 'right',
    width: 100,
    render: (n: number | null) => (n === null ? '—' : formatCredits(n)),
  },
  {
    title: '任务',
    dataIndex: 'jobId',
    width: 110,
    render: (id: string | null) =>
      id ? <Typography.Text code>{id.slice(0, 8)}</Typography.Text> : '—',
  },
  {
    title: '说明',
    dataIndex: 'reasonCode',
    render: (v: RewardReversalReason | null) => (v ? REWARD_REVERSAL_REASON_LABELS[v] : '—'),
  },
];

/** 开发者贡献奖励（11 REQ-004，/developer/rewards）。 */
export function Rewards() {
  usePageTitle('贡献奖励');
  // 17：日期范围同步网址（工作台“范围内发放”卡片跳转带上 from/to）
  const [range, setRange] = useUrlDayRange();
  const [page, setPage] = useState(1);
  const query = useDeveloperRewards({ page, ...isoRange(range) });
  const stats = [
    { key: 'balance', title: '奖励余额', tint: 'tint-mint', value: query.data?.balance },
    { key: 'granted', title: '累计发放', tint: 'tint-sky', value: query.data?.totalGranted },
    // 17：按日期筛选时显示范围内发放（与工作台卡片一致）
    ...(range
      ? [
          {
            key: 'granted-range',
            title: '所选范围发放',
            tint: 'tint-lavender',
            value: query.data?.grantedInRange ?? undefined,
            // 切换范围时旧数据只作占位：范围合计属于旧范围（或无范围时为空），新数据到达前显示加载（17 CR A4）
            pending: query.isPlaceholderData || query.data?.grantedInRange == null,
          },
        ]
      : []),
  ];

  return (
    <Flex vertical gap={24}>
      <div>
        <Typography.Title level={2} style={{ margin: 0 }}>
          贡献奖励
        </Typography.Title>
        <Typography.Text type="secondary">
          <InfoCircleOutlined />{' '}
          服务的结果被用户验收后，按服务报价发放的平台点数；不可提现、不可转让，也不能用于支付任务
        </Typography.Text>
      </div>
      {query.isError ? (
        <Card className="glass">
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        </Card>
      ) : (
        <>
          <Row gutter={[20, 20]}>
            {stats.map((s) => (
              <Col key={s.key} xs={24} sm={range ? 8 : 12}>
                <Card
                  className={`glass ${s.tint}`}
                  loading={query.isLoading || ('pending' in s && s.pending)}
                >
                  <Statistic
                    title={s.title}
                    value={s.value ?? 0}
                    formatter={(v) => formatCredits(Number(v))}
                    styles={{ content: { fontSize: 32, fontWeight: 650 } }}
                    data-testid={`rewards-${s.key}`}
                  />
                </Card>
              </Col>
            ))}
          </Row>
          <Card className="glass" title="奖励流水">
            <Flex vertical gap={16}>
              <DatePicker.RangePicker
                aria-label="奖励日期范围"
                style={{ width: 280 }}
                value={range}
                onChange={(v) => {
                  setRange(v);
                  setPage(1);
                }}
              />
              <Table<DeveloperRewardEntry>
                rowKey="id"
                columns={columns}
                dataSource={query.data?.items}
                loading={query.isFetching}
                scroll={{ x: 900 }}
                data-testid="rewards-ledger"
                locale={{ emptyText: <Empty description="暂无奖励记录" /> }}
                pagination={{
                  current: page,
                  pageSize: REWARDS_PAGE_SIZE,
                  total: query.data?.total ?? 0,
                  showSizeChanger: false,
                  showTotal: (total) => `共 ${total} 条`,
                  onChange: setPage,
                  hideOnSinglePage: true,
                }}
              />
            </Flex>
          </Card>
        </>
      )}
    </Flex>
  );
}
