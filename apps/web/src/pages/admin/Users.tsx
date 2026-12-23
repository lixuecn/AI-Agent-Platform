import { Button, Card, Descriptions, Drawer, Flex, Input, Select, Space, Table, Tag } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { Link } from 'react-router-dom';
import {
  type AdminUserView,
  DEVELOPER_STATUS_LABELS,
  type DeveloperStatus,
  ROLE_LABELS,
  ROLES,
  type Role,
  USER_STATUSES,
  type UserStatus,
} from '@agent-studio/contracts';
import { Empty, ErrorState, Loading } from '../../components/state';
import { useAdminUser, useAdminUsers, useSetUserStatus } from '../../features/admin/api';
import { adminPath } from '../../features/admin/sections';
import { formatCredits } from '../../features/credits/labels';
import {
  DetailError,
  fmtTime,
  ReasonModal,
  SectionTitle,
  ShortId,
  useDialog,
  useFilterParams,
} from './shared';

const USER_STATUS_LABELS: Record<UserStatus, string> = { ACTIVE: '正常', DISABLED: '已停用' };

function UserDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const q = useAdminUser(id);
  const u = q.data;
  return (
    <Drawer open title="用户详情" size={520} onClose={onClose}>
      {q.error ? (
        <DetailError error={q.error} onRetry={() => void q.refetch()} />
      ) : !u ? (
        <Loading />
      ) : (
        <Flex vertical gap={16}>
          <Descriptions column={1} size="small" bordered>
            <Descriptions.Item label="ID">
              <ShortId id={u.id} />
            </Descriptions.Item>
            <Descriptions.Item label="邮箱">{u.email}</Descriptions.Item>
            <Descriptions.Item label="昵称">{u.nickname}</Descriptions.Item>
            <Descriptions.Item label="角色">
              {u.roles.map((r) => ROLE_LABELS[r]).join('、')}
            </Descriptions.Item>
            <Descriptions.Item label="状态">{USER_STATUS_LABELS[u.status]}</Descriptions.Item>
            <Descriptions.Item label="开发者">
              {u.developerStatus
                ? DEVELOPER_STATUS_LABELS[u.developerStatus as DeveloperStatus]
                : '—'}
            </Descriptions.Item>
            <Descriptions.Item label="积分">
              {u.credits
                ? `可用 ${formatCredits(u.credits.available)} · 冻结 ${formatCredits(u.credits.held)}`
                : '—'}
            </Descriptions.Item>
            <Descriptions.Item label="任务数">{u.jobCount}</Descriptions.Item>
            <Descriptions.Item label="服务数">{u.agentCount}</Descriptions.Item>
            <Descriptions.Item label="注册时间">{fmtTime(u.createdAt)}</Descriptions.Item>
          </Descriptions>
          <Space wrap>
            <Link to={adminPath('credits', { userId: u.id })}>积分流水</Link>
            <Link to={adminPath('runs', { userId: u.id })}>执行记录</Link>
          </Space>
        </Flex>
      )}
    </Drawer>
  );
}

/** 用户（18 REQ-002，ADMIN）：查询、详情、停用与启用。 */
export function AdminUsers() {
  const [params, setFilter] = useFilterParams();
  const keyword = params.get('keyword') ?? undefined;
  const role = (ROLES as readonly string[]).includes(params.get('role') ?? '')
    ? (params.get('role') as Role)
    : undefined;
  const status = (USER_STATUSES as readonly string[]).includes(params.get('status') ?? '')
    ? (params.get('status') as UserStatus)
    : undefined;
  const page = Math.max(1, Number(params.get('page')) || 1);
  const pageSize = 20;
  const q = useAdminUsers({ keyword, role, status, page, pageSize });
  const setStatus = useSetUserStatus();
  const detail = useDialog<string>();
  const action = useDialog<{ user: AdminUserView; action: 'disable' | 'enable' }>();

  const columns: ColumnsType<AdminUserView> = [
    { title: '邮箱', dataIndex: 'email' },
    { title: '昵称', dataIndex: 'nickname' },
    {
      title: '角色',
      dataIndex: 'roles',
      render: (roles: Role[]) => roles.map((r) => <Tag key={r}>{ROLE_LABELS[r]}</Tag>),
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 90,
      render: (s: UserStatus) => (
        <Tag color={s === 'ACTIVE' ? 'green' : 'red'}>{USER_STATUS_LABELS[s]}</Tag>
      ),
    },
    { title: '注册时间', dataIndex: 'createdAt', width: 170, render: fmtTime },
    {
      title: '操作',
      key: 'op',
      width: 150,
      render: (_, u) => (
        <Space>
          <Button size="small" type="link" onClick={() => detail.open(u.id)}>
            详情
          </Button>
          <Button
            size="small"
            type="link"
            danger={u.status === 'ACTIVE'}
            onClick={() =>
              action.open({ user: u, action: u.status === 'ACTIVE' ? 'disable' : 'enable' })
            }
          >
            {u.status === 'ACTIVE' ? '停用' : '启用'}
          </Button>
        </Space>
      ),
    },
  ];

  return (
    <Flex vertical gap={16}>
      <SectionTitle title="用户" desc="停用后用户无法登录，进行中的会话立即失效。" />
      <Card className="glass">
        <Flex gap={12} wrap style={{ marginBottom: 16 }}>
          <Input.Search
            allowClear
            placeholder="邮箱或昵称"
            style={{ width: 240 }}
            defaultValue={keyword}
            aria-label="关键词"
            onSearch={(v) => setFilter({ keyword: v.trim() || undefined, page: undefined })}
          />
          <Select<Role>
            allowClear
            placeholder="全部角色"
            style={{ width: 140 }}
            value={role}
            aria-label="角色筛选"
            onChange={(v) => setFilter({ role: v, page: undefined })}
            options={ROLES.map((r) => ({ value: r, label: ROLE_LABELS[r] }))}
          />
          <Select<UserStatus>
            allowClear
            placeholder="全部状态"
            style={{ width: 120 }}
            value={status}
            aria-label="状态筛选"
            onChange={(v) => setFilter({ status: v, page: undefined })}
            options={USER_STATUSES.map((s) => ({ value: s, label: USER_STATUS_LABELS[s] }))}
          />
        </Flex>
        {q.error ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <Table<AdminUserView>
            rowKey="id"
            columns={columns}
            dataSource={q.data?.items}
            loading={q.isFetching}
            locale={{ emptyText: <Empty description="没有符合条件的用户" /> }}
            pagination={{
              current: page,
              pageSize,
              total: q.data?.total,
              showSizeChanger: false,
              onChange: (p) => setFilter({ page: p > 1 ? String(p) : undefined }),
            }}
            scroll={{ x: 820 }}
            data-testid="admin-users-table"
          />
        )}
      </Card>
      {detail.target && <UserDetail id={detail.target} onClose={detail.close} />}
      <ReasonModal
        open={!!action.target}
        title={action.target?.action === 'disable' ? '停用用户' : '启用用户'}
        okText={action.target?.action === 'disable' ? '停用' : '启用'}
        danger={action.target?.action === 'disable'}
        description={action.target?.user.email}
        onClose={action.close}
        onSubmit={({ reason }) =>
          setStatus.mutateAsync({
            id: action.target!.user.id,
            action: action.target!.action,
            reason,
          })
        }
      />
    </Flex>
  );
}
