import {
  Button,
  Card,
  DatePicker,
  Descriptions,
  Drawer,
  Flex,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { Link } from 'react-router-dom';
import {
  type AdminAttemptView,
  type AdminNodeView,
  type AdminRunSummary,
  RUN_STATUSES,
  type RunStatus,
} from '@agent-studio/contracts';
import { Empty, ErrorState, Loading } from '../../components/state';
import { useAdminRun, useAdminRuns, useCancelRun } from '../../features/admin/api';
import { adminPath } from '../../features/admin/sections';
import {
  HOLD_STATUS_LABELS,
  NODE_STATUS_LABELS,
  RUN_STATUS_COLORS,
  RUN_STATUS_LABELS,
} from '../../features/jobs/labels';
import { isoRange, useUrlDayRange } from '../../lib/day-range';
import {
  DetailError,
  fmtTime,
  IdSearch,
  ReasonModal,
  SectionTitle,
  ShortId,
  useDialog,
  useFilterParams,
  UUID_RE as UUID,
} from './shared';

/** 与 13 用户取消一致：只有这些状态能发起取消 */
const CANCELLABLE: readonly RunStatus[] = ['QUEUED', 'RETRY_WAIT', 'RUNNING', 'WAITING_EXTERNAL'];

export const attemptColumns: ColumnsType<AdminAttemptView> = [
  { title: '#', dataIndex: 'attemptNo', width: 50 },
  { title: '开始', dataIndex: 'startedAt', width: 170, render: fmtTime },
  { title: 'HTTP', dataIndex: 'statusCode', width: 70, render: (v) => v ?? '—' },
  { title: '错误类别', dataIndex: 'errorClass', render: (v) => v ?? '—' },
  { title: '错误码', dataIndex: 'errorCode', render: (v) => v ?? '—' },
  {
    title: '耗时',
    dataIndex: 'latencyMs',
    width: 90,
    align: 'right',
    render: (v: number | null) => (v === null ? '—' : `${v} ms`),
  },
];

function RunStatusTag({ status }: { status: RunStatus }) {
  return <Tag color={RUN_STATUS_COLORS[status]}>{RUN_STATUS_LABELS[status]}</Tag>;
}

function RunDetailDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const q = useAdminRun(id);
  const cancel = useCancelRun();
  const dialog = useDialog<true>();
  // 加载失败时不显示旧数据与操作（CR 第二批 I-05）
  const r = q.error ? undefined : q.data;
  // 详情出错时关闭已打开的取消弹窗；打开期间详情不可用或执行已结束时不允许确认（CR 第二批 R2-I02）
  if (q.error && dialog.target) dialog.close();
  const blocked = !dialog.target
    ? null
    : !r
      ? '执行详情不可用，请关闭后重新查看'
      : !CANCELLABLE.includes(r.status)
        ? '执行状态已变化，不能再取消'
        : null;

  const nodeColumns: ColumnsType<AdminNodeView> = [
    { title: '节点', dataIndex: 'nodeKey' },
    { title: '服务', dataIndex: 'agentName', render: (v) => v ?? '—' },
    {
      title: '状态',
      dataIndex: 'status',
      width: 100,
      render: (s: keyof typeof NODE_STATUS_LABELS) => NODE_STATUS_LABELS[s] ?? s,
    },
    { title: '报价', dataIndex: 'quotedCredits', width: 70, render: (v) => v ?? '—' },
    { title: '错误码', dataIndex: 'errorCode', render: (v) => v ?? '—' },
    {
      title: '调用',
      key: 'inv',
      render: (_, n) =>
        n.invocation ? (
          <Space size={4}>
            <ShortId id={n.invocation.id} />
            <Tag>{n.invocation.status}</Tag>
            {n.invocation.reconciliation && (
              <Tag color="purple">核对：{n.invocation.reconciliation.status}</Tag>
            )}
          </Space>
        ) : (
          '—'
        ),
    },
  ];

  return (
    <Drawer
      open
      title="执行详情"
      size={760}
      onClose={onClose}
      extra={
        r &&
        CANCELLABLE.includes(r.status) && (
          <Button danger disabled={q.isFetching} onClick={() => dialog.open(true)}>
            取消执行
          </Button>
        )
      }
    >
      {q.error ? (
        <DetailError error={q.error} onRetry={() => void q.refetch()} />
      ) : !r ? (
        <Loading />
      ) : (
        <Flex vertical gap={16} data-testid="admin-run-detail">
          <Descriptions column={2} size="small" bordered>
            <Descriptions.Item label="Run">
              <ShortId id={r.id} />
            </Descriptions.Item>
            <Descriptions.Item label="状态">
              <RunStatusTag status={r.status} />
            </Descriptions.Item>
            <Descriptions.Item label="任务" span={2}>
              {r.jobTitle} <ShortId id={r.jobId} />
              （任务状态 {r.jobStatus}）
            </Descriptions.Item>
            <Descriptions.Item label="用户" span={2}>
              {r.ownerEmail} <ShortId id={r.ownerId} />
            </Descriptions.Item>
            <Descriptions.Item label="冻结">
              {r.hold
                ? `${r.hold.amount}（${HOLD_STATUS_LABELS[r.hold.status] ?? r.hold.status}${
                    r.hold.consumed !== null ? `，消耗 ${r.hold.consumed}` : ''
                  }）`
                : '—'}
            </Descriptions.Item>
            <Descriptions.Item label="错误码">{r.errorCode ?? '—'}</Descriptions.Item>
            <Descriptions.Item label="创建">{fmtTime(r.createdAt)}</Descriptions.Item>
            <Descriptions.Item label="结束">{fmtTime(r.finishedAt)}</Descriptions.Item>
          </Descriptions>
          {r.status === 'UNKNOWN_OUTCOME' && (
            <Link to={adminPath('unknown')}>结果不明，去核对</Link>
          )}
          <Card size="small" title="节点与调用">
            <Table<AdminNodeView>
              rowKey="id"
              size="small"
              pagination={false}
              columns={nodeColumns}
              dataSource={r.nodes}
              scroll={{ x: 640 }}
              expandable={{
                rowExpandable: (n) => (n.invocation?.attempts.length ?? 0) > 0,
                expandedRowRender: (n) => (
                  <Table<AdminAttemptView>
                    rowKey="attemptNo"
                    size="small"
                    pagination={false}
                    columns={attemptColumns}
                    dataSource={n.invocation!.attempts}
                  />
                ),
              }}
            />
          </Card>
          <Card size="small" title="事件">
            <Table
              rowKey="seq"
              size="small"
              pagination={false}
              dataSource={r.events}
              columns={[
                { title: '#', dataIndex: 'seq', width: 50 },
                { title: '时间', dataIndex: 'at', width: 170, render: fmtTime },
                { title: '类型', dataIndex: 'type' },
                { title: '摘要', dataIndex: 'summary', render: (v) => v ?? '—' },
              ]}
            />
          </Card>
        </Flex>
      )}
      <ReasonModal
        open={!!dialog.target}
        title="取消执行"
        okText="取消执行"
        danger
        description={
          <Typography.Text type="secondary">
            与用户取消同一流程：未发出的调用直接取消并退款，可能已执行的调用转为结果不明，经核对处理。
          </Typography.Text>
        }
        blocked={blocked}
        waiting={q.isFetching}
        onClose={dialog.close}
        onSubmit={({ reason }) => cancel.mutateAsync({ id, reason })}
      />
    </Drawer>
  );
}

/** 执行查询（18 REQ-004，ADMIN、OPERATOR）：按 ID、用户、服务、状态、时间查询，详情与受控取消。 */
export function AdminRuns() {
  const [params, setFilter] = useFilterParams();
  const [range, setRange] = useUrlDayRange();
  const pick = (k: string) => {
    const v = params.get(k);
    return v && UUID.test(v) ? v : undefined;
  };
  const status = (RUN_STATUSES as readonly string[]).includes(params.get('status') ?? '')
    ? (params.get('status') as RunStatus)
    : undefined;
  const openId = pick('run');
  const q = useAdminRuns({
    id: pick('id'),
    userId: pick('userId'),
    agentId: pick('agentId'),
    status,
    ...isoRange(range),
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];

  const idInput = (key: string, placeholder: string) => (
    <IdSearch
      value={params.get(key) ?? undefined}
      placeholder={placeholder}
      onChange={(v) => setFilter({ [key]: v })}
    />
  );

  const columns: ColumnsType<AdminRunSummary> = [
    { title: '创建', dataIndex: 'createdAt', width: 170, render: fmtTime },
    {
      title: '任务',
      dataIndex: 'jobTitle',
      render: (t: string, r) => (
        <Button type="link" style={{ padding: 0 }} onClick={() => setFilter({ run: r.id })}>
          {t}
        </Button>
      ),
    },
    { title: '用户', dataIndex: 'ownerEmail' },
    {
      title: '服务',
      dataIndex: 'agentNames',
      render: (names: string[]) => names.join('、') || '—',
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 110,
      render: (s: RunStatus) => <RunStatusTag status={s} />,
    },
    { title: '冻结', dataIndex: 'holdCredits', width: 70, align: 'right' },
    { title: '错误码', dataIndex: 'errorCode', render: (v) => v ?? '—' },
  ];

  return (
    <Flex vertical gap={16}>
      <SectionTitle title="执行查询" desc="ID 可填任务、执行或调用 ID。" />
      <Card className="glass">
        <Flex gap={12} wrap style={{ marginBottom: 16 }}>
          {idInput('id', '任务 / 执行 / 调用 ID')}
          {idInput('userId', '用户 ID')}
          {idInput('agentId', '服务 ID')}
          <Select<RunStatus>
            allowClear
            placeholder="全部状态"
            style={{ width: 140 }}
            value={status}
            aria-label="状态筛选"
            onChange={(v) => setFilter({ status: v })}
            options={RUN_STATUSES.map((s) => ({ value: s, label: RUN_STATUS_LABELS[s] }))}
          />
          <DatePicker.RangePicker aria-label="创建日期范围" value={range} onChange={setRange} />
        </Flex>
        {q.error ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <>
            <Table<AdminRunSummary>
              rowKey="id"
              columns={columns}
              dataSource={items}
              loading={q.isLoading}
              pagination={false}
              locale={{ emptyText: <Empty description="没有符合条件的执行" /> }}
              scroll={{ x: 900 }}
              data-testid="admin-runs-table"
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
      {openId && (
        <RunDetailDrawer key={openId} id={openId} onClose={() => setFilter({ run: undefined })} />
      )}
    </Flex>
  );
}
