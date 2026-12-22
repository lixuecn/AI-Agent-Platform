import { Button, Card, Col, Descriptions, Empty, Flex, Row, Table, Tag, Typography } from 'antd';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { WorkflowNodeInfo } from '@agent-studio/contracts';
import { ErrorState, Loading } from '../../components/state';
import { useWorkflow, useWorkflows } from '../../features/workflows/api';
import { WorkflowGraph } from '../../features/workflows/WorkflowGraph';
import { usePageTitle } from '../../lib/use-page-title';

const range = (r: { min: number; max: number } | null) =>
  r === null ? '暂无可用服务' : r.min === r.max ? `${r.min} 积分` : `${r.min} – ${r.max} 积分`;

/** 模板详情：只读预览、节点能力与候选、参考报价。 */
function WorkflowPreview({ id }: { id: string }) {
  const navigate = useNavigate();
  const q = useWorkflow(id);
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const w = q.data!;
  const capabilityNames = Object.fromEntries(
    w.nodes.map((n) => [n.capabilityId, n.capabilityName]),
  );
  return (
    <Card
      className="glass"
      title={
        <span>
          {w.name} <Tag>v{w.version}</Tag>
        </span>
      }
      extra={
        <Button
          type="primary"
          disabled={w.totalRange === null}
          onClick={() => navigate(`/jobs/new?workflowId=${encodeURIComponent(w.id)}`)}
        >
          使用此模板发布任务
        </Button>
      }
    >
      <Flex vertical gap={16}>
        {w.description && (
          <Typography.Paragraph style={{ margin: 0 }}>{w.description}</Typography.Paragraph>
        )}
        <WorkflowGraph definition={w.definition} capabilityNames={capabilityNames} />
        <Table<WorkflowNodeInfo>
          size="small"
          rowKey="id"
          pagination={false}
          dataSource={w.nodes}
          columns={[
            { title: '节点', dataIndex: 'label' },
            { title: '能力', dataIndex: 'capabilityName' },
            {
              title: '必需',
              dataIndex: 'required',
              width: 70,
              render: (r: boolean) => (r ? '是' : '可选'),
            },
            { title: '可用服务', dataIndex: 'candidateCount', width: 90 },
            {
              title: '参考服务费',
              dataIndex: 'priceRange',
              render: (r: WorkflowNodeInfo['priceRange'], n: WorkflowNodeInfo) =>
                `${range(r)}${n.candidatesComplete ? '' : '（候选未扫描完整）'}`,
            },
          ]}
        />
        <Descriptions size="small" bordered column={1}>
          <Descriptions.Item label="参考总报价（含平台费）">
            <span data-testid="workflow-total">{range(w.totalRange)}</span>
          </Descriptions.Item>
        </Descriptions>
        <Typography.Text type="secondary">
          实际报价在发布任务时按当时的服务与价格计算；每个节点由匹配选出的服务执行，上游节点的输出按模板映射传给下游。
        </Typography.Text>
      </Flex>
    </Card>
  );
}

/** 工作流中心（15 REQ-002.03，PRD §6 /workflows）：内置模板列表与只读预览。 */
export function Workflows() {
  usePageTitle('工作流');
  const list = useWorkflows();
  const [params, setParams] = useSearchParams();
  if (list.isLoading) return <Loading />;
  if (list.error) return <ErrorState error={list.error} onRetry={() => void list.refetch()} />;
  const items = list.data!.items;
  const selected = params.get('id') ?? items[0]?.id ?? null;
  return (
    <Flex vertical gap={16}>
      <Typography.Title level={3} style={{ margin: 0 }}>
        工作流
      </Typography.Title>
      {items.length === 0 ? (
        <Empty description="暂无可用的工作流模板" />
      ) : (
        <Row gutter={[16, 16]}>
          <Col xs={24} lg={8}>
            <Flex vertical gap={12}>
              {items.map((w) => (
                <Card
                  key={w.id}
                  size="small"
                  hoverable
                  data-testid={`workflow-card-${w.key ?? w.id}`}
                  onClick={() => setParams({ id: w.id }, { replace: true })}
                  style={
                    selected === w.id ? { borderColor: 'var(--ant-color-primary)' } : undefined
                  }
                  title={w.name}
                  extra={<Tag>{w.nodeCount} 个节点</Tag>}
                >
                  <Typography.Paragraph
                    type="secondary"
                    ellipsis={{ rows: 2 }}
                    style={{ margin: 0 }}
                  >
                    {w.description}
                  </Typography.Paragraph>
                  <Flex wrap gap={4} style={{ marginTop: 8 }}>
                    {w.capabilities.map((c) => (
                      <Tag key={c}>{c}</Tag>
                    ))}
                  </Flex>
                </Card>
              ))}
            </Flex>
          </Col>
          <Col xs={24} lg={16}>
            {selected && <WorkflowPreview id={selected} />}
          </Col>
        </Row>
      )}
    </Flex>
  );
}
