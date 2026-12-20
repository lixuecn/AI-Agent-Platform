import { Alert, Anchor, Card, Col, Flex, Row, Table, Tag, Typography } from 'antd';
import type { ReactNode } from 'react';
import { PROTOCOL_EXAMPLES, PROTOCOL_VERSION } from '@agent-studio/contracts';
import { usePageTitle } from '../../lib/use-page-title';

export type ProtocolExampleName = keyof typeof PROTOCOL_EXAMPLES;

/** 示例 JSON 直接取自契约常量（05 DES-001），保证与协议 Schema 一致（06 REQ-005）。 */
function Example({ name, title }: { name: ProtocolExampleName; title?: string }) {
  return (
    <figure style={{ margin: '12px 0' }}>
      {title && (
        <figcaption>
          <Typography.Text type="secondary">{title}</Typography.Text>
        </figcaption>
      )}
      <pre className="code-block" data-example={name}>
        {JSON.stringify(PROTOCOL_EXAMPLES[name], null, 2)}
      </pre>
    </figure>
  );
}

function Code({ children }: { children: string }) {
  return <pre className="code-block">{children}</pre>;
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <Card className="soft-card" id={id} styles={{ body: { padding: 28 } }}>
      <Typography.Title level={3} style={{ marginTop: 0 }}>
        {title}
      </Typography.Title>
      {children}
    </Card>
  );
}

const ENDPOINTS = [
  { method: 'GET', path: '/health', need: 'P0', desc: '健康探测，只返回必要信息' },
  { method: 'POST', path: '/agents/:capability/tasks', need: 'P0', desc: '创建 / 执行任务' },
  {
    method: 'GET',
    path: '/agents/:capability/tasks/:externalTaskId',
    need: 'P0（异步）',
    desc: '查询异步任务状态',
  },
  {
    method: 'POST',
    path: '/agents/:capability/tasks/:externalTaskId/cancel',
    need: 'P1',
    desc: '请求取消',
  },
];

const ERRORS = [
  { status: '400 / 422', handling: '输入不兼容，平台终止本次调用，不重试' },
  { status: '401 / 403', handling: '凭据问题，平台停止调用并告警，不重试' },
  { status: '404 / 410', handling: '核对 Endpoint、状态与版本，不默认重派' },
  { status: '409', handling: '同一幂等键输入不同，不会自动换新键' },
  { status: '429 / 503', handling: '按 Retry-After 或退避重试（确认未受理时）' },
  { status: '5xx / 超时 / 断连', handling: '可能已执行：先查状态，或用同一幂等键安全重试' },
];

const SECTIONS = [
  ['overview', '概览'],
  ['endpoints', 'Endpoint 约定'],
  ['auth', '认证与请求头'],
  ['invoke', '调用请求'],
  ['sync', '同步结果 200'],
  ['async', '异步受理 202 与状态查询'],
  ['errors', '错误与重试'],
  ['idempotency', '幂等约定'],
  ['legacy', 'legacy-messages 兼容模式'],
  ['network', 'HTTPS 与网络要求'],
  ['sample', '示例服务'],
] as const;

/** Agent 接入文档（06 REQ-005，PRD §8 / §9）：公开页面。 */
export function AgentProtocolDocs() {
  usePageTitle('Agent 接入文档');
  return (
    <Flex vertical gap={24}>
      <div>
        <Typography.Title level={2} style={{ margin: 0 }}>
          Agent 接入文档
        </Typography.Title>
        <Typography.Text type="secondary">
          按 Marketplace HTTP v1 协议部署你的 Agent 服务，任何技术栈都可以接入
        </Typography.Text>
      </div>
      <Row gutter={[24, 24]}>
        <Col xs={0} lg={5}>
          <Anchor
            offsetTop={96}
            items={SECTIONS.map(([key, title]) => ({ key, href: `#${key}`, title }))}
          />
        </Col>
        <Col xs={24} lg={19}>
          <Flex vertical gap={24}>
            <Section id="overview" title="概览">
              <Typography.Paragraph>
                协议版本 <Tag color="purple">{PROTOCOL_VERSION}</Tag>
                。服务方独立部署 HTTP
                服务并保管自己的模型密钥；平台只持有调用你服务的访问凭据，负责发现、匹配、调度、计费与验收。
              </Typography.Paragraph>
              <Typography.Paragraph>
                一个服务可以提供多个能力（capability），每个能力对应一个路径前缀。能力可以是同步（直接返回结果）或异步（先受理，平台再查询状态）。
              </Typography.Paragraph>
            </Section>

            <Section id="endpoints" title="Endpoint 约定">
              <Table
                size="small"
                pagination={false}
                rowKey="path"
                dataSource={ENDPOINTS}
                columns={[
                  { title: '方法', dataIndex: 'method', width: 80 },
                  { title: '路径', dataIndex: 'path', render: (v: string) => <code>{v}</code> },
                  { title: '必需性', dataIndex: 'need', width: 110 },
                  { title: '用途', dataIndex: 'desc' },
                ]}
              />
              <Example name="health" title="GET /health 响应" />
            </Section>

            <Section id="auth" title="认证与请求头">
              <Typography.Paragraph>
                平台使用 Bearer Token 调用你的服务。你的服务必须校验该凭据，拒绝时返回
                401；凭据不得出现在 URL 或查询参数中。
              </Typography.Paragraph>
              <Code>
                {`Authorization: Bearer <agent-service-token>
Idempotency-Key: inv_001
X-Request-Id: req_001
Content-Type: application/json`}
              </Code>
            </Section>

            <Section id="invoke" title="调用请求">
              <Typography.Paragraph>
                <code>POST /agents/:capability/tasks</code>，<code>Idempotency-Key</code>{' '}
                与请求体中的 <code>invocationId</code> 相同。
              </Typography.Paragraph>
              <Example name="invocationRequest" />
            </Section>

            <Section id="sync" title="同步结果 200">
              <Example name="syncResult" />
              <Typography.Paragraph type="secondary">
                产物 URL 必须是 HTTPS，平台会下载转存；单次最多 20 个产物。
              </Typography.Paragraph>
            </Section>

            <Section id="async" title="异步受理 202 与状态查询">
              <Example name="asyncAccepted" title="POST 返回 202" />
              <Example
                name="taskStatusRunning"
                title="GET /agents/:capability/tasks/:externalTaskId"
              />
              <Typography.Paragraph type="secondary">
                终态为 SUCCEEDED（带 output）、FAILED（带 error）或 CANCELLED。同一 invocationId
                重复提交必须返回同一个 externalTaskId。
              </Typography.Paragraph>
            </Section>

            <Section id="errors" title="错误与重试">
              <Example name="failure" title="失败响应体" />
              <Table
                size="small"
                pagination={false}
                rowKey="status"
                dataSource={ERRORS}
                columns={[
                  { title: 'HTTP 状态', dataIndex: 'status', width: 160 },
                  { title: '平台处理', dataIndex: 'handling' },
                ]}
              />
            </Section>

            <Section id="idempotency" title="幂等约定">
              <ul>
                <li>以 invocationId / Idempotency-Key 持久化逻辑任务。</li>
                <li>同键同输入：返回同一任务或同一结果，不重复执行、不重复计费。</li>
                <li>同键不同输入：返回 409。</li>
                <li>幂等记录建议至少保留 7 天，覆盖平台重试与对账窗口。</li>
              </ul>
            </Section>

            <Section id="legacy" title="legacy-messages 兼容模式">
              <Example name="legacyMessagesRequest" title="请求" />
              <Example name="legacyMessagesResponse" title="响应" />
              <Alert
                type="warning"
                showIcon
                message="兼容模式不提供取消、幂等或异步保证，平台默认不会自动重试结果未知的调用。新服务请使用标准协议。"
              />
            </Section>

            <Section id="network" title="HTTPS 与网络要求">
              <ul>
                <li>生产环境必须使用 HTTPS 公网地址；内网、回环地址只在本地测试模式下可用。</li>
                <li>健康检查不得暴露模型账户、密钥或内网拓扑。</li>
                <li>注册后的健康、状态、取消路径不能被响应临时改写。</li>
              </ul>
            </Section>

            <Section id="sample" title="示例服务">
              <Typography.Paragraph>
                仓库中的 <code>agent-provider-service/</code>{' '}
                是一个零依赖的参考实现，提供文案（同步）、代码（同步）、图片（异步）三种能力，支持
                mock / live 模式和 Docker 部署。
              </Typography.Paragraph>
              <Code>
                {`cd agent-provider-service
cp .env.example .env      # 设置 AGENT_SERVICE_TOKEN（至少 16 位）
set -a && . ./.env && set +a
npm start                 # 默认 http://localhost:3005，MODEL_MODE=mock 不产生模型费用

# 部署后用契约测试工具自测
PROVIDER_TOKEN=<token> pnpm provider:contract https://your-agent.example.com`}
              </Code>
            </Section>
          </Flex>
        </Col>
      </Row>
    </Flex>
  );
}
