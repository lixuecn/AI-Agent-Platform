import { Button, Card, DatePicker, Flex, Form, Input, Radio, Select, Table, Tag } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { Link } from 'react-router-dom';
import type { AdminAttemptView, AdminInvocationView } from '@agent-studio/contracts';
import { Empty, ErrorState } from '../../components/state';
import {
  type AdminInvocationOutcome,
  type AdminInvocationStatus,
  useAdminInvocations,
  useReconcile,
} from '../../features/admin/api';
import { adminPath } from '../../features/admin/sections';
import { isoRange, useUrlDayRange } from '../../lib/day-range';
import { attemptColumns } from './Runs';
import { fmtTime, ReasonModal, SectionTitle, ShortId, useDialog, useFilterParams } from './shared';

const STATUSES: { value: AdminInvocationStatus; label: string; color: string }[] = [
  { value: 'UNKNOWN', label: '结果不明', color: 'orange' },
  { value: 'FAILED', label: '失败', color: 'red' },
  { value: 'SUCCEEDED', label: '成功', color: 'green' },
];
/** 工作台口径：只含已外发的调用，取消后完成的不计，失败含超时 */
const OUTCOMES: { value: AdminInvocationOutcome; label: string }[] = [
  { value: 'failed', label: '工作台口径：确定失败（含超时）' },
  { value: 'unknown', label: '工作台口径：结果不明' },
];
const REC_LABELS: Record<string, string> = {
  PENDING: '核对中',
  APPLIED: '已生效',
  REJECTED: '未生效',
};

interface ReconcileForm {
  resolution: 'succeeded' | 'failed';
  evidence: string;
  externalTaskId?: string;
}

/**
 * 未知结果（18 REQ-004，ADMIN、OPERATOR）：结果不明的调用逐条核对。判定成功时平台向服务方查询结果，
 * 查到才按成功收尾（用户确认的口径）；核对异步生效，状态在列表中刷新。
 */
export function AdminUnknown() {
  const [params, setFilter] = useFilterParams();
  const [range, setRange] = useUrlDayRange();
  // outcome：10 平台结果口径（工作台卡片跳转用，与卡片计数一致，CR 第二批 I-01）；与 status 二选一
  const outcome = OUTCOMES.find((o) => o.value === params.get('outcome'))?.value;
  const raw = params.get('status');
  const status = outcome
    ? undefined
    : raw === 'ALL'
      ? undefined
      : (STATUSES.find((s) => s.value === raw)?.value ?? 'UNKNOWN');
  const q = useAdminInvocations({ status, outcome, ...isoRange(range) });
  const filterValue = outcome ? `outcome:${outcome}` : (status ?? 'ALL');
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const reconcile = useReconcile();
  const dialog = useDialog<AdminInvocationView>();

  const columns: ColumnsType<AdminInvocationView> = [
    { title: '创建', dataIndex: 'createdAt', width: 170, render: fmtTime },
    {
      title: '服务',
      dataIndex: 'agentName',
      render: (n: string, i) => `${n} · v${i.version}`,
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 100,
      render: (s: string) => {
        const m = STATUSES.find((x) => x.value === s);
        return <Tag color={m?.color}>{m?.label ?? s}</Tag>;
      },
    },
    { title: '外部任务号', dataIndex: 'externalTaskId', render: (v) => v ?? '—' },
    { title: '尝试', dataIndex: 'attemptCount', width: 60, align: 'right' },
    { title: '错误码', dataIndex: 'errorCode', render: (v) => v ?? '—' },
    {
      title: '核对',
      dataIndex: 'reconciliation',
      render: (r: AdminInvocationView['reconciliation']) =>
        r ? (
          <Tag color={r.status === 'APPLIED' ? 'green' : r.status === 'REJECTED' ? 'red' : 'blue'}>
            {r.resolution === 'succeeded' ? '判定成功' : '判定失败'} · {REC_LABELS[r.status]}
            {r.rejectReason ? `（${r.rejectReason}）` : ''}
          </Tag>
        ) : (
          '—'
        ),
    },
    {
      title: '执行',
      dataIndex: 'runId',
      width: 100,
      render: (id: string) => <Link to={adminPath('runs', { run: id })}>{id.slice(0, 8)}</Link>,
    },
    {
      title: '操作',
      key: 'op',
      width: 80,
      render: (_, i) =>
        i.status === 'UNKNOWN' && (!i.reconciliation || i.reconciliation.status === 'REJECTED') ? (
          <Button size="small" type="link" onClick={() => dialog.open(i)}>
            核对
          </Button>
        ) : null,
    },
  ];

  const t = dialog.target;
  return (
    <Flex vertical gap={16}>
      <SectionTitle
        title="未知结果"
        desc="判定成功需能向服务方查到结果；查不到时核对不生效，可补充证据后重新核对。判定失败会退款且不计奖励。"
      />
      <Card className="glass">
        <Flex gap={12} wrap style={{ marginBottom: 16 }}>
          <Select<string>
            style={{ width: 240 }}
            value={filterValue}
            aria-label="状态筛选"
            onChange={(v) =>
              v.startsWith('outcome:')
                ? setFilter({ outcome: v.slice('outcome:'.length), status: undefined })
                : setFilter({ status: v === 'UNKNOWN' ? undefined : v, outcome: undefined })
            }
            options={[
              ...STATUSES,
              { value: 'ALL', label: '全部' },
              ...OUTCOMES.map((o) => ({ value: `outcome:${o.value}`, label: o.label })),
            ]}
          />
          <DatePicker.RangePicker aria-label="创建日期范围" value={range} onChange={setRange} />
        </Flex>
        {q.error ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <>
            <Table<AdminInvocationView>
              rowKey="id"
              columns={columns}
              dataSource={items}
              loading={q.isLoading}
              pagination={false}
              locale={{ emptyText: <Empty description="没有符合条件的调用" /> }}
              scroll={{ x: 1000 }}
              data-testid="admin-invocations-table"
              expandable={{
                rowExpandable: (i) => i.attempts.length > 0 || !!i.errorMessage,
                expandedRowRender: (i) => (
                  <Flex vertical gap={8}>
                    {i.errorMessage && <div>错误信息：{i.errorMessage}</div>}
                    <div>
                      调用 ID：
                      <ShortId id={i.id} />
                    </div>
                    <Table<AdminAttemptView>
                      rowKey="attemptNo"
                      size="small"
                      pagination={false}
                      columns={attemptColumns}
                      dataSource={i.attempts}
                    />
                  </Flex>
                ),
              }}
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
      <ReasonModal<ReconcileForm>
        open={!!t}
        title="核对未知结果"
        okText="提交核对"
        description={t && `${t.agentName} · v${t.version} · 调用 ${t.id.slice(0, 8)}`}
        initialValues={{ resolution: 'failed', externalTaskId: t?.externalTaskId ?? undefined }}
        onClose={dialog.close}
        onSubmit={(v) =>
          reconcile.mutateAsync({
            id: t!.id,
            resolution: v.resolution,
            evidence: v.evidence.trim(),
            externalTaskId: v.externalTaskId?.trim() || undefined,
            reason: v.reason,
          })
        }
      >
        <Form.Item name="resolution" label="判定" rules={[{ required: true }]}>
          <Radio.Group
            options={[
              { value: 'succeeded', label: '服务方已执行成功' },
              { value: 'failed', label: '服务方未执行或执行失败' },
            ]}
          />
        </Form.Item>
        <Form.Item
          name="evidence"
          label="证据"
          rules={[
            {
              validator: (_, v: string | undefined) => {
                const len = (v ?? '').trim().length;
                if (len < 5) return Promise.reject(new Error('请填写证据说明（至少 5 个字符）'));
                if (len > 1000) return Promise.reject(new Error('证据最多 1000 个字符'));
                return Promise.resolve();
              },
            },
          ]}
          extra="外部任务号查询结果、服务方书面确认等"
        >
          <Input.TextArea rows={3} maxLength={1000} showCount />
        </Form.Item>
        <Form.Item
          name="externalTaskId"
          label="外部任务号"
          extra="判定成功时用于向服务方查询结果；调用上已记录的任务号优先"
        >
          <Input maxLength={200} disabled={!!t?.externalTaskId} />
        </Form.Item>
      </ReasonModal>
    </Flex>
  );
}
