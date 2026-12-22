import { InfoCircleOutlined } from '@ant-design/icons';
import {
  Card,
  Col,
  DatePicker,
  Flex,
  Row,
  Segmented,
  Select,
  Statistic,
  Table,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import dayjs, { type Dayjs } from 'dayjs';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  CREDIT_LEDGER_TYPES,
  CREDITS_PAGE_SIZE,
  type CreditLedgerEntry,
  type CreditLedgerType,
  type CreditUsageGroup,
  type UsageGroupBy,
} from '@agent-studio/contracts';
import { Empty } from '../components/state/Empty';
import { ErrorState } from '../components/state/ErrorState';
import {
  type DateRange,
  useCreditAccount,
  useCreditLedger,
  useCreditUsage,
} from '../features/credits/api';
import {
  CREDIT_LEDGER_TYPE_LABELS,
  formatCredits,
  formatDelta,
  LEDGER_TYPE_COLORS,
} from '../features/credits/labels';
import { parseDayRange, withDayRange } from '../lib/day-range';
import { usePageTitle } from '../lib/use-page-title';

type RangeValue = [Dayjs | null, Dayjs | null] | null;

/** 本地日期的起止换算为带时区的 ISO 时间。 */
function toRange(value: RangeValue): DateRange {
  return {
    from: value?.[0]?.startOf('day').toISOString(),
    to: value?.[1]?.endOf('day').toISOString(),
  };
}

function deltaCell(n: number) {
  const color = n > 0 ? '#16a34a' : n < 0 ? '#dc2626' : undefined;
  return (
    <span style={{ color, fontVariantNumeric: 'tabular-nums', fontWeight: n ? 500 : 400 }}>
      {formatDelta(n)}
    </span>
  );
}

const ledgerColumns: ColumnsType<CreditLedgerEntry> = [
  {
    title: '类型',
    dataIndex: 'type',
    width: 120,
    render: (t: CreditLedgerType) => (
      <Tag color={LEDGER_TYPE_COLORS[t]} variant="filled">
        {CREDIT_LEDGER_TYPE_LABELS[t]}
      </Tag>
    ),
  },
  { title: '可用变动', dataIndex: 'deltaAvailable', align: 'right', width: 120, render: deltaCell },
  { title: '冻结变动', dataIndex: 'deltaHeld', align: 'right', width: 120, render: deltaCell },
  {
    title: '关联任务',
    dataIndex: 'jobId',
    width: 140,
    render: (id: string | null) =>
      id ? (
        <Link to={`/jobs/${id}`}>{id.slice(0, 8)}</Link>
      ) : (
        <Typography.Text type="secondary">—</Typography.Text>
      ),
  },
  {
    title: '说明',
    dataIndex: 'reason',
    ellipsis: true,
    render: (r: string | null) => r ?? <Typography.Text type="secondary">—</Typography.Text>,
  },
  {
    title: '时间',
    dataIndex: 'createdAt',
    width: 180,
    render: (t: string) => dayjs(t).format('YYYY-MM-DD HH:mm:ss'),
  },
];

/** 积分流水：类型与日期范围同步网址（17：工作台“范围内结算消费”卡片跳转带上 type=SETTLE 与 from/to） */
function LedgerTab() {
  const [params, setParams] = useSearchParams();
  const rawType = params.get('type');
  const type = CREDIT_LEDGER_TYPES.includes(rawType as CreditLedgerType)
    ? (rawType as CreditLedgerType)
    : undefined;
  const setType = (v: CreditLedgerType | undefined) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (v) next.set('type', v);
        else next.delete('type');
        return next;
      },
      { replace: true },
    );
  const range = parseDayRange(params);
  const setRange = (v: RangeValue) => setParams((prev) => withDayRange(prev, v), { replace: true });
  const [page, setPage] = useState(1);
  const query = useCreditLedger({ type, page, ...toRange(range) });

  return (
    <Flex vertical gap={16}>
      <Flex gap={12} wrap>
        <Select
          aria-label="流水类型"
          allowClear
          placeholder="全部类型"
          style={{ width: 160 }}
          value={type}
          onChange={(v) => {
            setType(v);
            setPage(1);
          }}
          options={CREDIT_LEDGER_TYPES.map((t) => ({
            value: t,
            label: CREDIT_LEDGER_TYPE_LABELS[t],
          }))}
        />
        <DatePicker.RangePicker
          aria-label="流水日期范围"
          value={range}
          onChange={(v) => {
            setRange(v);
            setPage(1);
          }}
        />
      </Flex>
      {query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <Table<CreditLedgerEntry>
          rowKey="id"
          columns={ledgerColumns}
          dataSource={query.data?.items}
          loading={query.isFetching}
          scroll={{ x: 800 }}
          locale={{ emptyText: <Empty description="暂无流水" /> }}
          pagination={{
            current: page,
            pageSize: CREDITS_PAGE_SIZE,
            total: query.data?.total ?? 0,
            showSizeChanger: false,
            showTotal: (total) => `共 ${total} 条`,
            onChange: setPage,
            hideOnSinglePage: true,
          }}
        />
      )}
    </Flex>
  );
}

function UsageTab() {
  const [groupBy, setGroupBy] = useState<UsageGroupBy>('model');
  const [range, setRange] = useState<RangeValue>(null);
  const query = useCreditUsage({ groupBy, ...toRange(range) });

  const columns: ColumnsType<CreditUsageGroup> = [
    {
      title: groupBy === 'model' ? '模型 / 工具' : '任务',
      dataIndex: 'key',
      render: (key: string | null) =>
        groupBy === 'job' ? (
          key ? (
            <Link to={`/jobs/${key}`}>{key.slice(0, 8)}</Link>
          ) : (
            <Typography.Text type="secondary">未关联任务</Typography.Text>
          )
        ) : (
          <Typography.Text code>{key}</Typography.Text>
        ),
    },
    { title: '调用次数', dataIndex: 'calls', align: 'right', render: formatCredits },
    { title: '输入 Token', dataIndex: 'inputTokens', align: 'right', render: formatCredits },
    { title: '输出 Token', dataIndex: 'outputTokens', align: 'right', render: formatCredits },
    {
      title: '消耗积分',
      dataIndex: 'credits',
      align: 'right',
      render: (n: number) => <strong>{formatCredits(n)}</strong>,
    },
  ];

  return (
    <Flex vertical gap={16}>
      <Flex gap={12} wrap>
        <Segmented<UsageGroupBy>
          value={groupBy}
          onChange={setGroupBy}
          options={[
            { value: 'model', label: '按模型' },
            { value: 'job', label: '按任务' },
          ]}
        />
        <DatePicker.RangePicker aria-label="用量日期范围" value={range} onChange={setRange} />
      </Flex>
      {query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <Table<CreditUsageGroup>
          rowKey={(r) => r.key ?? '__none__'}
          columns={columns}
          dataSource={query.data}
          loading={query.isFetching}
          scroll={{ x: 640 }}
          pagination={false}
          locale={{ emptyText: <Empty description="暂无用量记录，执行任务后会在这里统计" /> }}
        />
      )}
    </Flex>
  );
}

/** 积分账户（03 REQ-007）。 */
export function Credits() {
  usePageTitle('积分账户');
  const account = useCreditAccount();

  const stats = [
    { key: 'available', title: '可用积分', tint: 'tint-sky', value: account.data?.available },
    { key: 'held', title: '冻结中', tint: 'tint-lavender', value: account.data?.held },
    { key: 'consumed', title: '累计消费', tint: 'tint-mint', value: account.data?.totalConsumed },
  ];

  return (
    <Flex vertical gap={24}>
      <div>
        <Typography.Title level={2} style={{ margin: 0 }}>
          积分账户
        </Typography.Title>
        <Typography.Text type="secondary">
          <InfoCircleOutlined />{' '}
          积分是平台内的虚拟额度，用于支付任务执行的模型与工具费用，不可提现或转让
        </Typography.Text>
      </div>

      {account.isError ? (
        <Card className="glass">
          <ErrorState error={account.error} onRetry={() => void account.refetch()} />
        </Card>
      ) : (
        <Row gutter={[20, 20]}>
          {stats.map((s) => (
            <Col key={s.key} xs={24} sm={8}>
              <Card className={`glass ${s.tint}`} loading={account.isLoading}>
                <Statistic
                  title={s.title}
                  value={s.value ?? 0}
                  formatter={(v) => formatCredits(Number(v))}
                  styles={{ content: { fontSize: 32, fontWeight: 650 } }}
                  data-testid={`credits-${s.key}`}
                />
              </Card>
            </Col>
          ))}
        </Row>
      )}

      <Card className="glass" styles={{ body: { paddingTop: 8 } }}>
        <Tabs
          items={[
            { key: 'ledger', label: '积分流水', children: <LedgerTab /> },
            { key: 'usage', label: '用量统计', children: <UsageTab /> },
          ]}
        />
      </Card>
    </Flex>
  );
}
