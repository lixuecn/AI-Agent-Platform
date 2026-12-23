import { Button, Card, DatePicker, Flex, Select, Switch, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import { Link } from 'react-router-dom';
import {
  ADMIN_ALERT_DAYS,
  ADMIN_ALERT_KINDS,
  ADMIN_ALERT_LIMIT,
  type AdminAlert,
  type AdminAlertKind,
} from '@agent-studio/contracts';
import { Empty, ErrorState } from '../../components/state';
import { useAckAlert, useAdminAlerts } from '../../features/admin/api';
import { adminPath } from '../../features/admin/sections';
import { fmtTime, ReasonModal, SectionTitle, useDialog, useFilterParams } from './shared';

export const ALERT_KIND_LABELS: Record<AdminAlertKind, string> = {
  RUN_FAILED: '执行失败',
  UNKNOWN_OUTCOME: '结果不明',
  OUTBOX_FAILED: '投递失败',
  CREDENTIAL_REJECTED: '凭据鉴权失败',
  AGENT_OFFLINE: '服务离线',
  RECONCILE_DIFF: '对账差异',
};
/** 有时间窗的类别：起点只作用于这些；其余是当前状态，不受起点影响 */
const WINDOWED: readonly AdminAlertKind[] = ['RUN_FAILED', 'CREDENTIAL_REJECTED', 'RECONCILE_DIFF'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function AlertLink({ a }: { a: AdminAlert }) {
  switch (a.kind) {
    case 'UNKNOWN_OUTCOME':
      return <Link to={adminPath('runs', { run: a.key })}>查看执行</Link>;
    case 'AGENT_OFFLINE':
    case 'CREDENTIAL_REJECTED':
      return <Link to={adminPath('health')}>健康总览</Link>;
    case 'RUN_FAILED':
      return <Link to={adminPath('runs', { status: 'FAILED' })}>失败执行</Link>;
    default:
      return null;
  }
}

/**
 * 告警（18 REQ-008，ADMIN、OPERATOR）：按类别汇总，确认后默认不再显示（确认需理由，记入审计）。
 * 起点只作用于有时间窗的类别（执行失败、凭据鉴权失败、对账差异），默认近 7 天；
 * 结果不明、投递失败、服务离线是当前状态，始终显示到问题解除为止。
 */
export function AdminAlerts() {
  const [params, setFilter] = useFilterParams();
  const kind = (ADMIN_ALERT_KINDS as readonly string[]).includes(params.get('kind') ?? '')
    ? (params.get('kind') as AdminAlertKind)
    : undefined;
  const includeAcked = params.get('includeAcked') === 'true';
  const dayParam = (k: string) => {
    const v = params.get(k);
    return v && DAY.test(v) && dayjs(v).isValid() ? dayjs(v) : null;
  };
  const sinceDay = dayParam('since');
  // 终点（含当天）：17 工作台“积分一致性告警”卡片跳转带范围终点（CR 第二批 I-02）
  const untilDay = dayParam('until');
  const q = useAdminAlerts({
    kind,
    includeAcked,
    since: sinceDay?.startOf('day').toISOString(),
    until: untilDay?.endOf('day').toISOString(),
  });
  const ack = useAckAlert();
  const dialog = useDialog<AdminAlert>();

  const columns: ColumnsType<AdminAlert> = [
    {
      title: '类别',
      dataIndex: 'kind',
      width: 130,
      render: (k: AdminAlertKind) => <Tag>{ALERT_KIND_LABELS[k]}</Tag>,
    },
    { title: '告警', dataIndex: 'title' },
    { title: '次数', dataIndex: 'count', width: 70, align: 'right' },
    { title: '最近发生', dataIndex: 'lastAt', width: 170, render: fmtTime },
    {
      title: '确认',
      dataIndex: 'acked',
      width: 200,
      render: (a: AdminAlert['acked']) =>
        a ? (
          <Typography.Text type="secondary" title={a.reason}>
            已确认 · {fmtTime(a.at)}
          </Typography.Text>
        ) : (
          <Tag color="orange">未确认</Tag>
        ),
    },
    {
      title: '操作',
      key: 'op',
      width: 150,
      render: (_, a) => (
        <Flex gap={8}>
          <AlertLink a={a} />
          {!a.acked && (
            <Button size="small" type="link" onClick={() => dialog.open(a)}>
              确认
            </Button>
          )}
        </Flex>
      ),
    },
  ];

  const t = dialog.target;
  return (
    <Flex vertical gap={16}>
      <SectionTitle
        title="告警"
        desc={`起点与终点只作用于${WINDOWED.map((k) => ALERT_KIND_LABELS[k]).join('、')}（默认近 ${ADMIN_ALERT_DAYS} 天至今）；结果不明、投递失败、服务离线按当前状态显示。每类最多显示最近 ${ADMIN_ALERT_LIMIT} 条。`}
      />
      <Card className="glass">
        <Flex gap={12} wrap align="center" style={{ marginBottom: 16 }}>
          <Select<AdminAlertKind>
            allowClear
            placeholder="全部类别"
            style={{ width: 160 }}
            value={kind}
            aria-label="类别筛选"
            onChange={(v) => setFilter({ kind: v })}
            options={ADMIN_ALERT_KINDS.map((k) => ({ value: k, label: ALERT_KIND_LABELS[k] }))}
          />
          <DatePicker
            aria-label="起点"
            placeholder={`起点（默认近 ${ADMIN_ALERT_DAYS} 天）`}
            value={sinceDay}
            onChange={(d) => setFilter({ since: d ? d.format('YYYY-MM-DD') : undefined })}
          />
          <DatePicker
            aria-label="终点"
            placeholder="终点（默认至今）"
            value={untilDay}
            onChange={(d) => setFilter({ until: d ? d.format('YYYY-MM-DD') : undefined })}
          />
          <Flex gap={6} align="center">
            <Switch
              size="small"
              checked={includeAcked}
              aria-label="包含已确认"
              onChange={(v) => setFilter({ includeAcked: v ? 'true' : undefined })}
            />
            <span>包含已确认</span>
          </Flex>
        </Flex>
        {q.error ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <Table<AdminAlert>
            rowKey={(a) => `${a.kind}:${a.key}`}
            columns={columns}
            dataSource={q.data}
            loading={q.isLoading}
            pagination={{ pageSize: 50, hideOnSinglePage: true }}
            locale={{ emptyText: <Empty description="没有告警" /> }}
            scroll={{ x: 900 }}
            data-testid="admin-alerts-table"
          />
        )}
      </Card>
      <ReasonModal
        open={!!t}
        title="确认告警"
        okText="确认"
        description={t && `${ALERT_KIND_LABELS[t.kind]}：${t.title}`}
        onClose={dialog.close}
        onSubmit={({ reason }) => ack.mutateAsync({ kind: t!.kind, key: t!.key, reason })}
      />
    </Flex>
  );
}
