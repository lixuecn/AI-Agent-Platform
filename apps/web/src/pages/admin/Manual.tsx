import { App, Button, Card, Flex, Form, Radio, Table, Tag } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { Link } from 'react-router-dom';
import {
  type AdminCaseView,
  type AdminRunSummary,
  type ManualReviewAction,
  REVIEW_CASE_STATUS_LABELS,
  type ReviewCaseStatus,
} from '@agent-studio/contracts';
import { Empty, ErrorState } from '../../components/state';
import { useHandleCase, useManualQueue } from '../../features/admin/api';
import { adminPath } from '../../features/admin/sections';
import { RUN_STATUS_LABELS } from '../../features/jobs/labels';
import { fmtTime, ReasonModal, SectionTitle, ShortId, useDialog } from './shared';

const KIND_LABELS: Record<string, string> = { REJECTED: '验收拒绝', OVERDUE: '超期未验收' };
const ACTIONS: { value: ManualReviewAction; label: string }[] = [
  { value: 'redo', label: '重做（不额外收费）' },
  { value: 'settle', label: '按已交付结算' },
  { value: 'refund', label: '全额退还' },
];

/**
 * 人工处理（18 REQ-007，ADMIN）：16 的人工处理单（拒绝超限、超期未验收），
 * 以及服务被禁用后结果不明的执行（到“未知结果”核对）。
 */
export function AdminManual() {
  const { message } = App.useApp();
  const q = useManualQueue();
  const handle = useHandleCase();
  const dialog = useDialog<AdminCaseView>();

  const caseColumns: ColumnsType<AdminCaseView> = [
    { title: '创建', dataIndex: 'createdAt', width: 170, render: fmtTime },
    { title: '任务', dataIndex: 'jobTitle' },
    {
      title: '类别',
      dataIndex: 'kind',
      width: 120,
      render: (k: string, c) => (
        <>
          {KIND_LABELS[k] ?? k}
          {c.overLimit && <Tag color="red">超出重做上限</Tag>}
        </>
      ),
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 150,
      render: (s: string) => REVIEW_CASE_STATUS_LABELS[s as ReviewCaseStatus] ?? s,
    },
    { title: '升级时间', dataIndex: 'escalatedAt', width: 170, render: fmtTime },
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
      render: (_, c) =>
        c.status === 'MANUAL' || c.status === 'OPEN' ? (
          <Button size="small" type="link" onClick={() => dialog.open(c)}>
            处理
          </Button>
        ) : null,
    },
  ];

  const runColumns: ColumnsType<AdminRunSummary> = [
    { title: '创建', dataIndex: 'createdAt', width: 170, render: fmtTime },
    { title: '任务', dataIndex: 'jobTitle' },
    { title: '服务', dataIndex: 'agentNames', render: (n: string[]) => n.join('、') },
    {
      title: '状态',
      dataIndex: 'status',
      width: 110,
      render: (s: AdminRunSummary['status']) => RUN_STATUS_LABELS[s],
    },
    {
      title: '执行',
      dataIndex: 'id',
      width: 160,
      render: (id: string) => (
        <Flex gap={8}>
          <ShortId id={id} />
          <Link to={adminPath('unknown')}>去核对</Link>
        </Flex>
      ),
    },
  ];

  const t = dialog.target;
  return (
    <Flex vertical gap={16}>
      <SectionTitle title="人工处理" desc="处理说明对任务发布者可见，并记入审计。" />
      {q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <>
          <Card className="glass" title="验收处理单">
            <Table<AdminCaseView>
              rowKey="id"
              columns={caseColumns}
              dataSource={q.data?.cases}
              loading={q.isLoading}
              pagination={{ pageSize: 20, hideOnSinglePage: true }}
              locale={{ emptyText: <Empty description="没有待处理的处理单" /> }}
              scroll={{ x: 900 }}
              data-testid="admin-cases-table"
            />
          </Card>
          <Card className="glass" title="服务被禁用、结果不明的执行">
            <Table<AdminRunSummary>
              rowKey="id"
              columns={runColumns}
              dataSource={q.data?.disabledRuns}
              loading={q.isLoading}
              pagination={{ pageSize: 20, hideOnSinglePage: true }}
              locale={{ emptyText: <Empty description="没有此类执行" /> }}
              scroll={{ x: 760 }}
            />
          </Card>
        </>
      )}
      <ReasonModal<{ action: ManualReviewAction }>
        open={!!t}
        title="人工处理"
        okText="提交"
        reasonLabel="处理说明"
        description={t && `${t.jobTitle} · ${KIND_LABELS[t.kind] ?? t.kind}`}
        onClose={dialog.close}
        onSubmit={async (v) => {
          const r = await handle.mutateAsync({ id: t!.id, action: v.action, reason: v.reason });
          void message.success(r.replayed ? '该处理单已处理过' : '已处理');
        }}
      >
        <Form.Item
          name="action"
          label="处理方式"
          rules={[{ required: true, message: '请选择处理方式' }]}
        >
          <Radio.Group options={ACTIONS} />
        </Form.Item>
      </ReasonModal>
    </Flex>
  );
}
