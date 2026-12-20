import { PlusOutlined } from '@ant-design/icons';
import { Button, Card, Flex, Table, Typography } from 'antd';
import { Link } from 'react-router-dom';
import type { AgentSummaryView } from '@agent-studio/contracts';
import { ErrorState } from '../../../components/state';
import { useMyAgents } from '../../../features/registry/api';
import { AgentStatusTag, DraftStatusTag, HealthTag } from '../../../features/registry/labels';
import { usePageTitle } from '../../../lib/use-page-title';

/** 我的服务（07 REQ-007）：发布状态与健康状态分开显示。 */
export function AgentList() {
  usePageTitle('我的服务');
  const agents = useMyAgents();
  if (agents.error)
    return <ErrorState error={agents.error} onRetry={() => void agents.refetch()} />;
  return (
    <Flex vertical gap={24}>
      <Flex justify="space-between" align="center">
        <div>
          <Typography.Title level={2} style={{ margin: 0 }}>
            我的服务
          </Typography.Title>
          <Typography.Text type="secondary">管理你注册的 Agent 服务与版本</Typography.Text>
        </div>
        <Link to="/developer/agents/register">
          <Button type="primary" icon={<PlusOutlined />}>
            注册服务
          </Button>
        </Link>
      </Flex>
      <Card className="soft-card">
        <Table<AgentSummaryView>
          rowKey="id"
          loading={agents.isLoading}
          dataSource={agents.data ?? []}
          pagination={false}
          locale={{ emptyText: '还没有注册服务' }}
          columns={[
            {
              title: '名称',
              dataIndex: 'name',
              render: (name: string, a) => (
                <Link to={`/developer/agents/${a.id}/settings`}>{name}</Link>
              ),
            },
            {
              title: '发布状态',
              render: (_, a) => (
                <Flex gap={4} wrap>
                  <AgentStatusTag status={a.status} />
                  <DraftStatusTag status={a.currentVersion === null ? 'CLEAN' : a.draftStatus} />
                </Flex>
              ),
            },
            { title: '健康', render: (_, a) => <HealthTag health={a.health} /> },
            {
              title: '当前版本',
              dataIndex: 'currentVersion',
              render: (v: number | null) => (v === null ? '—' : `v${v}`),
            },
            {
              title: '更新时间',
              dataIndex: 'updatedAt',
              render: (v: string) => new Date(v).toLocaleString('zh-CN'),
            },
          ]}
        />
      </Card>
    </Flex>
  );
}
