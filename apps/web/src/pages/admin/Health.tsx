import { Button, Card, Flex, Select, Table, Tag } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { Link } from 'react-router-dom';
import { type AdminHealthRow, hasAdminPermission } from '@agent-studio/contracts';
import { Empty, ErrorState } from '../../components/state';
import { type AdminHealthStatus, useAdminHealth } from '../../features/admin/api';
import { adminPath } from '../../features/admin/sections';
import { useSession } from '../../features/auth/session';
import { HealthTag } from '../../features/registry/labels';
import { fmtTime, SectionTitle, useFilterParams } from './shared';

const STATUSES: { value: AdminHealthStatus; label: string }[] = [
  { value: 'HEALTHY', label: '健康' },
  { value: 'DEGRADED', label: '降级' },
  { value: 'OFFLINE', label: '离线' },
  { value: 'UNKNOWN', label: '未知' },
];

const pct = (v: number | null) => (v === null ? '样本不足' : `${Math.round(v * 1000) / 10}%`);

/** 健康总览（18 REQ-004，ADMIN、OPERATOR）：已发布服务的健康、近 24 小时错误率与占用。 */
export function AdminHealth() {
  const { user } = useSession();
  const canReview = hasAdminPermission(user?.roles ?? [], 'review');
  const [params, setFilter] = useFilterParams();
  const status = STATUSES.find((s) => s.value === params.get('status'))?.value;
  const q = useAdminHealth(status);

  const columns: ColumnsType<AdminHealthRow> = [
    {
      title: '服务',
      dataIndex: 'name',
      render: (n: string, r) =>
        canReview ? <Link to={adminPath('agents', { id: r.agentId })}>{n}</Link> : n,
    },
    {
      title: '健康',
      dataIndex: 'status',
      width: 110,
      render: (s: AdminHealthStatus) => <HealthTag health={s} />,
    },
    { title: '原因', dataIndex: 'reason', render: (v) => v ?? '—' },
    {
      title: '最近探测',
      dataIndex: 'lastProbeAt',
      width: 200,
      render: (t: string | null, r) =>
        t ? (
          <>
            {fmtTime(t)}{' '}
            <Tag color={r.lastProbeOk ? 'green' : 'red'}>{r.lastProbeOk ? '成功' : '失败'}</Tag>
          </>
        ) : (
          '—'
        ),
    },
    { title: '错误率', dataIndex: 'errorRate', width: 90, render: pct },
    { title: '结果不明率', dataIndex: 'unknownRate', width: 100, render: pct },
    { title: '样本', dataIndex: 'samples', width: 70, align: 'right' },
    {
      title: '活动占用',
      dataIndex: 'activeLeases',
      width: 90,
      align: 'right',
      render: (n: number, r) =>
        n > 0 ? <Link to={adminPath('runs', { agentId: r.agentId })}>{n}</Link> : n,
    },
  ];

  return (
    <Flex vertical gap={16}>
      <SectionTitle
        title="健康"
        desc="错误率与结果不明率为近 24 小时（10 口径），样本不足不计算。"
      />
      <Card className="glass">
        <Flex gap={12} wrap style={{ marginBottom: 16 }}>
          <Select<AdminHealthStatus>
            allowClear
            placeholder="全部健康状态"
            style={{ width: 160 }}
            value={status}
            aria-label="健康筛选"
            onChange={(v) => setFilter({ status: v })}
            options={STATUSES}
          />
          <Button onClick={() => void q.refetch()} loading={q.isFetching}>
            刷新
          </Button>
        </Flex>
        {q.error ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <Table<AdminHealthRow>
            rowKey="agentId"
            columns={columns}
            dataSource={q.data}
            loading={q.isLoading}
            pagination={{ pageSize: 50, showSizeChanger: false, hideOnSinglePage: true }}
            locale={{ emptyText: <Empty description="没有符合条件的服务" /> }}
            scroll={{ x: 960 }}
            data-testid="admin-health-table"
          />
        )}
      </Card>
    </Flex>
  );
}
