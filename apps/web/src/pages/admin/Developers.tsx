import { Button, Card, Flex, Select, Space, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  DEVELOPER_STATUS_LABELS,
  DEVELOPER_STATUSES,
  type DeveloperProfileView,
  type DeveloperStatus,
  hasAdminPermission,
} from '@agent-studio/contracts';
import { Empty, ErrorState } from '../../components/state';
import {
  useDeveloperApplications,
  useReviewDeveloper,
  useRevokeDeveloper,
} from '../../features/admin/api';
import { useSession } from '../../features/auth/session';
import { fmtTime, ReasonModal, SectionTitle, useDialog, useFilterParams } from './shared';

const STATUS_COLORS: Record<DeveloperStatus, string> = {
  PENDING: 'blue',
  APPROVED: 'green',
  REJECTED: 'red',
  REVOKED: 'default',
};

type Action = { dev: DeveloperProfileView; kind: 'APPROVE' | 'REJECT' | 'REVOKE' };

/** 开发者审核（18 REQ-003，ADMIN、REVIEWER）：审核申请；撤销身份仅 ADMIN。 */
export function AdminDevelopers() {
  const { user } = useSession();
  const canRevoke = hasAdminPermission(user?.roles ?? [], 'riskControl');
  const [params, setFilter] = useFilterParams();
  const raw = params.get('status');
  // 默认看待审核；status=ALL 看全部
  const status =
    raw === 'ALL'
      ? undefined
      : (DEVELOPER_STATUSES as readonly string[]).includes(raw ?? '')
        ? (raw as DeveloperStatus)
        : 'PENDING';
  const page = Math.max(1, Number(params.get('page')) || 1);
  const pageSize = 20;
  const q = useDeveloperApplications({ status, page, pageSize });
  const review = useReviewDeveloper();
  const revoke = useRevokeDeveloper();
  const dialog = useDialog<Action>();

  const columns: ColumnsType<DeveloperProfileView> = [
    { title: '显示名', dataIndex: 'displayName' },
    { title: '联系邮箱', dataIndex: 'contactEmail' },
    {
      title: '服务介绍',
      dataIndex: 'serviceIntro',
      render: (t: string) => (
        <Typography.Paragraph ellipsis={{ rows: 2, expandable: true }} style={{ margin: 0 }}>
          {t}
        </Typography.Paragraph>
      ),
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 90,
      render: (s: DeveloperStatus) => (
        <Tag color={STATUS_COLORS[s]}>{DEVELOPER_STATUS_LABELS[s]}</Tag>
      ),
    },
    { title: '版本', dataIndex: 'revision', width: 60, align: 'right' },
    { title: '提交时间', dataIndex: 'submittedAt', width: 170, render: fmtTime },
    {
      title: '操作',
      key: 'op',
      width: 150,
      render: (_, d) => (
        <Space>
          {d.status === 'PENDING' && (
            <>
              <Button
                size="small"
                type="link"
                onClick={() => dialog.open({ dev: d, kind: 'APPROVE' })}
              >
                通过
              </Button>
              <Button
                size="small"
                type="link"
                danger
                onClick={() => dialog.open({ dev: d, kind: 'REJECT' })}
              >
                驳回
              </Button>
            </>
          )}
          {d.status === 'APPROVED' && canRevoke && (
            <Button
              size="small"
              type="link"
              danger
              onClick={() => dialog.open({ dev: d, kind: 'REVOKE' })}
            >
              撤销身份
            </Button>
          )}
        </Space>
      ),
    },
  ];

  const t = dialog.target;
  const titles = { APPROVE: '通过开发者申请', REJECT: '驳回开发者申请', REVOKE: '撤销开发者身份' };

  return (
    <Flex vertical gap={16}>
      <SectionTitle
        title="开发者审核"
        desc="审核意见对申请人可见。撤销身份会暂停其已发布的服务。"
      />
      <Card className="glass">
        <Flex gap={12} wrap style={{ marginBottom: 16 }}>
          <Select<string>
            style={{ width: 160 }}
            value={status ?? 'ALL'}
            aria-label="状态筛选"
            onChange={(v) =>
              setFilter({ status: v === 'PENDING' ? undefined : v, page: undefined })
            }
            options={[
              ...DEVELOPER_STATUSES.map((s) => ({ value: s, label: DEVELOPER_STATUS_LABELS[s] })),
              { value: 'ALL', label: '全部' },
            ]}
          />
        </Flex>
        {q.error ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <Table<DeveloperProfileView>
            rowKey="id"
            columns={columns}
            dataSource={q.data?.items}
            loading={q.isFetching}
            locale={{ emptyText: <Empty description="没有符合条件的申请" /> }}
            pagination={{
              current: page,
              pageSize,
              total: q.data?.total,
              showSizeChanger: false,
              onChange: (p) => setFilter({ page: p > 1 ? String(p) : undefined }),
            }}
            scroll={{ x: 900 }}
            data-testid="admin-developers-table"
          />
        )}
      </Card>
      <ReasonModal
        open={!!t}
        title={t ? titles[t.kind] : ''}
        okText={t?.kind === 'APPROVE' ? '通过' : t?.kind === 'REJECT' ? '驳回' : '撤销'}
        danger={t?.kind !== 'APPROVE'}
        reasonLabel={t?.kind === 'REVOKE' ? '理由' : '审核意见'}
        description={t && `${t.dev.displayName}（${t.dev.contactEmail}）· 版本 ${t.dev.revision}`}
        onClose={dialog.close}
        onSubmit={({ reason }) =>
          t!.kind === 'REVOKE'
            ? revoke.mutateAsync({ id: t!.dev.id, reason })
            : review.mutateAsync({
                id: t!.dev.id,
                decision: t!.kind as 'APPROVE' | 'REJECT',
                revision: t!.dev.revision,
                note: reason,
              })
        }
      />
    </Flex>
  );
}
