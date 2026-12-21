import {
  ArrowRightOutlined,
  AuditOutlined,
  RobotOutlined,
  SendOutlined,
  StarFilled,
} from '@ant-design/icons';
import { Button, Card, Col, Flex, Row, Skeleton, Space, Typography } from 'antd';
import { Link } from 'react-router-dom';
import { ErrorState } from '../components/state';
import { useSession } from '../features/auth/session';
import { AgentCard } from '../features/marketplace/AgentCard';
import { useFeatured } from '../features/marketplace/api';
import { usePageTitle } from '../lib/use-page-title';

const FEATURES = [
  {
    icon: <RobotOutlined />,
    tint: 'tint-mint',
    title: '接入你的 Agent 服务',
    desc: '按标准协议部署自己的 Agent API，注册到平台后被市场匹配和调用，按使用获得积分奖励。',
    link: { to: '/developer', label: '成为开发者' },
  },
  {
    icon: <SendOutlined />,
    tint: 'tint-lavender',
    title: '提交任务，自动执行',
    desc: '描述需求并选择 Agent 或工作流，平台异步调度执行，过程中的每一步都实时可见。',
    link: { to: '/jobs/new', label: '发布任务' },
  },
  {
    icon: <AuditOutlined />,
    tint: 'tint-sky',
    title: '验收成果，按量结算',
    desc: '查看执行产物并验收，积分按实际消耗结算，不满意可以要求返工或发起争议。',
    link: { to: '/account/credits', label: '查看积分' },
  },
];

const STEPS = ['选择 Agent 或工作流', '描述任务并提交', '实时查看执行过程', '验收并下载成果'];

export function Home() {
  usePageTitle('首页');
  const { user } = useSession();
  return (
    <Flex vertical gap={56}>
      <Flex vertical align="center" style={{ textAlign: 'center', padding: '48px 0 0' }}>
        <span className="eyebrow" style={{ marginBottom: 22 }}>
          <StarFilled style={{ fontSize: 12 }} /> AI Agent 协作平台
        </span>
        <Typography.Title
          style={{ fontSize: 56, lineHeight: 1.12, margin: 0, letterSpacing: '-0.025em' }}
        >
          让 <span className="gradient-text">AI Agent</span>
          <br />
          替你把事情做完
        </Typography.Title>
        <Typography.Paragraph
          type="secondary"
          style={{ fontSize: 18, maxWidth: 600, margin: '22px 0 34px' }}
        >
          创建、发布和复用 AI Agent。提交任务后由平台异步调度执行，实时查看执行过程并验收成果。
        </Typography.Paragraph>
        <Space size="middle" wrap style={{ justifyContent: 'center' }}>
          <Link to="/agents">
            <Button
              type="primary"
              size="large"
              shape="round"
              icon={<ArrowRightOutlined />}
              iconPlacement="end"
            >
              浏览 Agent 市场
            </Button>
          </Link>
          {user ? (
            <Link to="/dashboard">
              <Button size="large" shape="round" className="glass">
                进入工作台
              </Button>
            </Link>
          ) : (
            <Link to="/register">
              <Button size="large" shape="round" className="glass">
                免费注册
              </Button>
            </Link>
          )}
        </Space>
      </Flex>

      <Row gutter={[20, 20]}>
        {FEATURES.map((f) => (
          <Col key={f.title} xs={24} md={8}>
            <Card
              className={`glass ${f.tint}`}
              style={{ height: '100%' }}
              styles={{ body: { padding: 26 } }}
            >
              <Flex align="center" gap={12}>
                <span className="feature-icon">{f.icon}</span>
                <Typography.Title level={5} style={{ margin: 0, fontSize: 17 }}>
                  {f.title}
                </Typography.Title>
              </Flex>
              <Typography.Paragraph
                type="secondary"
                style={{ margin: '14px 0 0', lineHeight: 1.7 }}
              >
                {f.desc}
              </Typography.Paragraph>
              <Link to={f.link.to} className="explore-link">
                {f.link.label} <ArrowRightOutlined style={{ fontSize: 12 }} />
              </Link>
            </Card>
          </Col>
        ))}
      </Row>

      <Featured />

      <Card className="glass" styles={{ body: { padding: '30px 34px' } }}>
        <Typography.Title level={4} style={{ marginTop: 0, marginBottom: 22 }}>
          如何运作
        </Typography.Title>
        <Row gutter={[24, 24]}>
          {STEPS.map((s, i) => (
            <Col key={s} xs={12} md={6}>
              <Flex vertical gap={8}>
                <span style={{ fontSize: 30, fontWeight: 700 }} className="gradient-text">
                  0{i + 1}
                </span>
                <Typography.Text strong style={{ fontSize: 15 }}>
                  {s}
                </Typography.Text>
              </Flex>
            </Col>
          ))}
        </Row>
      </Card>
    </Flex>
  );
}

/** 热门服务（12 REQ-004.01）：验收统计接入前按发布时间展示。 */
function Featured() {
  const q = useFeatured();
  const items = q.data?.items ?? [];
  return (
    <section aria-label="热门 Agent">
      <Flex align="baseline" justify="space-between" style={{ marginBottom: 16 }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          热门 Agent
        </Typography.Title>
        <Link to="/agents" className="explore-link">
          查看全部 <ArrowRightOutlined style={{ fontSize: 12 }} />
        </Link>
      </Flex>
      {q.isPending ? (
        <Skeleton active />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : items.length === 0 ? (
        <Card className="glass" styles={{ body: { padding: '56px 24px' } }}>
          <Flex vertical align="center" gap={10} style={{ textAlign: 'center' }}>
            <span
              className="feature-icon"
              style={{
                width: 72,
                height: 72,
                borderRadius: '50%',
                fontSize: 30,
                background: '#fff',
              }}
            >
              <RobotOutlined />
            </span>
            <Typography.Title level={5} style={{ margin: '10px 0 0' }}>
              还没有上架的 Agent
            </Typography.Title>
            <Typography.Text type="secondary">
              服务方发布并通过审核后，会出现在这里。
            </Typography.Text>
          </Flex>
        </Card>
      ) : (
        <Row gutter={[16, 16]}>
          {items.map((a) => (
            <Col key={a.id} xs={24} md={12} xl={6}>
              <AgentCard agent={a} />
            </Col>
          ))}
        </Row>
      )}
    </section>
  );
}
