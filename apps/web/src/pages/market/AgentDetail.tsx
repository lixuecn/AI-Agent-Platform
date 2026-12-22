import { ArrowLeftOutlined, SendOutlined } from '@ant-design/icons';
import {
  Alert,
  Button,
  Card,
  Col,
  Descriptions,
  Flex,
  Row,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import { Link, useParams } from 'react-router-dom';
import {
  AGENT_CATEGORY_LABELS,
  DATA_POLICY_LABELS,
  type InputFieldSummary,
} from '@agent-studio/contracts';
import { Empty, ErrorState, Loading } from '../../components/state';
import { ApiError } from '../../lib/api-client';
import {
  AgentAvatar,
  HealthTag,
  modeText,
  p50Text,
  priceText,
  ratingText,
  successText,
} from '../../features/marketplace/AgentCard';
import { useMarketAgent } from '../../features/marketplace/api';
import { AgentReviews } from '../../features/reviews/AgentReviews';
import { usePageTitle } from '../../lib/use-page-title';

function lengthText(f: InputFieldSummary) {
  if (f.minLength !== null && f.maxLength !== null) return `${f.minLength}–${f.maxLength}`;
  if (f.maxLength !== null) return `≤ ${f.maxLength}`;
  if (f.minLength !== null) return `≥ ${f.minLength}`;
  return '—';
}

const FIELD_COLUMNS = [
  {
    title: '字段',
    key: 'name',
    render: (_: unknown, f: InputFieldSummary) => (
      <Space size={4} direction="vertical">
        <Typography.Text code>{f.name}</Typography.Text>
        {f.title && <Typography.Text type="secondary">{f.title}</Typography.Text>}
      </Space>
    ),
  },
  {
    title: '类型',
    key: 'type',
    render: (_: unknown, f: InputFieldSummary) =>
      f.enum ? `${f.type}（${f.enum.join(' / ')}）` : f.type,
  },
  {
    title: '必填',
    key: 'required',
    render: (_: unknown, f: InputFieldSummary) => (f.required ? '是' : '否'),
  },
  { title: '长度', key: 'len', render: (_: unknown, f: InputFieldSummary) => lengthText(f) },
  {
    title: '说明',
    key: 'description',
    render: (_: unknown, f: InputFieldSummary) => f.description ?? '—',
  },
];

/** Agent 详情（12 REQ-002 / REQ-004.02）。 */
export function AgentDetail() {
  const { id = '' } = useParams();
  const { query: q, sessionError, retrySession } = useMarketAgent(id);
  usePageTitle(q.data?.name ?? 'Agent 详情');

  // 会话查询失败时详情不会请求（无法确定是否为所有者），显示错误并允许重试
  if (sessionError && !q.data)
    return <ErrorState error={sessionError} onRetry={() => void retrySession()} />;
  if (q.isPending) return <Loading />;
  if (q.isError) {
    if (q.error instanceof ApiError && q.error.status === 404)
      return (
        <Empty
          description="服务不存在或未公开"
          action={
            <Link to="/agents">
              <Button>返回市场</Button>
            </Link>
          }
        />
      );
    return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  }
  const a = q.data;
  const publishUrl = `/jobs/new?agentId=${encodeURIComponent(a.id)}`;

  return (
    <Flex vertical gap={20}>
      <Link to="/agents">
        <ArrowLeftOutlined /> 返回市场
      </Link>
      <Card className="glass" styles={{ body: { padding: 24 } }}>
        <Flex gap={16} wrap align="flex-start">
          <AgentAvatar name={a.name} size={64} />
          <Flex vertical gap={6} style={{ flex: 1, minWidth: 220 }}>
            <Typography.Title level={2} style={{ margin: 0 }}>
              {a.name}
            </Typography.Title>
            <Space wrap size={[6, 6]}>
              <Tag>{AGENT_CATEGORY_LABELS[a.category]}</Tag>
              {a.capabilities.map((c) => (
                <Tag key={c.id} color="purple">
                  {c.name}
                </Tag>
              ))}
              {a.tags.map((t) => (
                <Link key={t} to={`/agents?tags=${encodeURIComponent(t)}`}>
                  <Tag color="blue">#{t}</Tag>
                </Link>
              ))}
            </Space>
            <HealthTag status={a.health} />
          </Flex>
          <Flex vertical align="flex-end" gap={8}>
            <Typography.Title level={3} style={{ margin: 0 }}>
              {priceText(a.price)}
            </Typography.Title>
            {a.callable ? (
              <Link to={publishUrl}>
                <Button type="primary" size="large" icon={<SendOutlined />}>
                  使用此服务发布任务
                </Button>
              </Link>
            ) : (
              <Button type="primary" size="large" icon={<SendOutlined />} disabled>
                服务离线，暂不可用
              </Button>
            )}
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              另收平台服务费，以下单时报价为准
            </Typography.Text>
          </Flex>
        </Flex>
      </Card>

      <Alert
        type="info"
        showIcon
        message="任务数据将发送给独立服务方处理"
        description={
          <>
            数据声明：{DATA_POLICY_LABELS[a.dataPolicy]}
            {a.dataPolicyNote && (
              <>
                <br />
                说明：{a.dataPolicyNote}
              </>
            )}
          </>
        }
      />

      <Row gutter={[20, 20]}>
        <Col xs={24} lg={16}>
          <Flex vertical gap={20}>
            <Card title="服务介绍" className="glass">
              <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', margin: 0 }}>
                {a.description}
              </Typography.Paragraph>
            </Card>
            <Card title="输入要求" className="glass">
              {a.inputFields.length === 0 ? (
                <Typography.Text type="secondary">未声明结构化输入字段</Typography.Text>
              ) : (
                <Table
                  rowKey="name"
                  size="small"
                  pagination={false}
                  scroll={{ x: true }}
                  columns={FIELD_COLUMNS}
                  dataSource={a.inputFields}
                />
              )}
              {a.outputDescription && (
                <Typography.Paragraph style={{ marginTop: 16, marginBottom: 0 }}>
                  <Typography.Text strong>输出：</Typography.Text>
                  {a.outputDescription}
                </Typography.Paragraph>
              )}
            </Card>
            <Card title="使用示例" className="glass">
              {a.examples.length === 0 ? (
                <Typography.Text type="secondary">服务方未提供示例</Typography.Text>
              ) : (
                <Flex vertical gap={8}>
                  {a.examples.map((e, i) => (
                    <pre key={i} className="code-block" style={{ margin: 0, overflowX: 'auto' }}>
                      {JSON.stringify(e, null, 2)}
                    </pre>
                  ))}
                </Flex>
              )}
            </Card>
            <Card title="用户评价" className="glass">
              <AgentReviews agentId={a.id} first={a.reviews} />
            </Card>
          </Flex>
        </Col>
        <Col xs={24} lg={8}>
          <Flex vertical gap={20}>
            <Card title="服务信息" className="glass">
              <Descriptions column={1} size="small">
                <Descriptions.Item label="执行模式">{modeText(a.executionMode)}</Descriptions.Item>
                <Descriptions.Item label="超时">{a.timeoutSeconds} 秒</Descriptions.Item>
                <Descriptions.Item label="评分">{ratingText(a.rating)}</Descriptions.Item>
                <Descriptions.Item label="成功率">{successText(a.successRate)}</Descriptions.Item>
                <Descriptions.Item label="预计耗时">
                  {p50Text(a.p50Ms)}（历史统计，非保证）
                </Descriptions.Item>
                <Descriptions.Item label="版本">v{a.version}</Descriptions.Item>
                <Descriptions.Item label="发布时间">
                  {new Date(a.publishedAt).toLocaleString('zh-CN')}
                </Descriptions.Item>
              </Descriptions>
            </Card>
            <Card title="服务方" className="glass">
              <Typography.Text strong>{a.developer.displayName}</Typography.Text>
              {a.developer.bio && (
                <Typography.Paragraph type="secondary" style={{ margin: '8px 0 0' }}>
                  {a.developer.bio}
                </Typography.Paragraph>
              )}
            </Card>
          </Flex>
        </Col>
      </Row>
    </Flex>
  );
}
