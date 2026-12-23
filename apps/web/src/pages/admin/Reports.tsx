import { Button, Card, Flex, Rate, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type { AdminReportGroup } from '@agent-studio/contracts';
import { Empty, ErrorState } from '../../components/state';
import { useReviewReports, useSetReviewVisibility } from '../../features/admin/api';
import { fmtTime, ReasonModal, SectionTitle, useDialog } from './shared';

/** 评价举报（18 REQ-007，ADMIN）：按评价汇总举报，隐藏或恢复评价（评分随之重算）。 */
export function AdminReports() {
  const q = useReviewReports();
  const setVisibility = useSetReviewVisibility();
  const dialog = useDialog<{ group: AdminReportGroup; action: 'hide' | 'restore' }>();

  const columns: ColumnsType<AdminReportGroup> = [
    { title: '服务', dataIndex: 'agentName', width: 160 },
    {
      title: '评价',
      dataIndex: 'comment',
      render: (c: string, g) => (
        <Flex vertical gap={4}>
          <Rate disabled value={g.rating} style={{ fontSize: 14 }} />
          <Typography.Paragraph ellipsis={{ rows: 2, expandable: true }} style={{ margin: 0 }}>
            {c || '（无文字）'}
          </Typography.Paragraph>
        </Flex>
      ),
    },
    {
      title: '状态',
      dataIndex: 'reviewStatus',
      width: 90,
      render: (s: string) =>
        s === 'HIDDEN' ? <Tag color="red">已隐藏</Tag> : <Tag color="green">可见</Tag>,
    },
    { title: '举报数', dataIndex: 'reports', width: 80, align: 'right' },
    {
      title: '举报理由',
      dataIndex: 'reasons',
      render: (r: string[]) => r.map((x) => <Tag key={x}>{x}</Tag>),
    },
    { title: '最近举报', dataIndex: 'lastReportedAt', width: 170, render: fmtTime },
    {
      title: '操作',
      key: 'op',
      width: 80,
      render: (_, g) => (
        <Button
          size="small"
          type="link"
          danger={g.reviewStatus !== 'HIDDEN'}
          onClick={() =>
            dialog.open({ group: g, action: g.reviewStatus === 'HIDDEN' ? 'restore' : 'hide' })
          }
        >
          {g.reviewStatus === 'HIDDEN' ? '恢复' : '隐藏'}
        </Button>
      ),
    },
  ];

  const t = dialog.target;
  return (
    <Flex vertical gap={16}>
      <SectionTitle title="举报" desc="隐藏的评价不在市场展示，也不计入评分。" />
      <Card className="glass">
        {q.error ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <Table<AdminReportGroup>
            rowKey="reviewId"
            columns={columns}
            dataSource={q.data}
            loading={q.isLoading}
            pagination={{ pageSize: 20, hideOnSinglePage: true }}
            locale={{ emptyText: <Empty description="没有举报" /> }}
            scroll={{ x: 960 }}
            data-testid="admin-reports-table"
          />
        )}
      </Card>
      <ReasonModal
        open={!!t}
        title={t?.action === 'hide' ? '隐藏评价' : '恢复评价'}
        okText={t?.action === 'hide' ? '隐藏' : '恢复'}
        danger={t?.action === 'hide'}
        description={t && `${t.group.agentName} · ${t.group.rating} 星`}
        onClose={dialog.close}
        onSubmit={({ reason }) =>
          setVisibility.mutateAsync({ id: t!.group.reviewId, action: t!.action, reason })
        }
      />
    </Flex>
  );
}
