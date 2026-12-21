import { CheckCircleFilled, CloseCircleFilled, MinusCircleFilled } from '@ant-design/icons';
import {
  Alert,
  App,
  Button,
  Card,
  Collapse,
  Flex,
  Input,
  List,
  Radio,
  Tag,
  Typography,
} from 'antd';
import { useEffect, useState } from 'react';
import {
  AGENT_TEST_MODE_LABELS,
  AGENT_TEST_MODES,
  type AgentDetailView,
  type AgentTestMode,
  type AgentTestRecordView,
  runAgentTestSchema,
  sampleInputFor,
} from '@agent-studio/contracts';
import { ErrorState, Loading } from '../../../components/state';
import { errorMessage } from '../../../features/auth/form';
import { useAgentTests, useRunAgentTest } from '../../../features/registry/api';

const fmt = (t: string) => new Date(t).toLocaleString('zh-CN');

const STATUS_ICON = {
  passed: <CheckCircleFilled style={{ color: '#22c55e' }} />,
  failed: <CloseCircleFilled style={{ color: '#ef4444' }} />,
  skipped: <MinusCircleFilled style={{ color: '#94a3b8' }} />,
} as const;
const STATUS_LABEL = { passed: '通过', failed: '未通过', skipped: '跳过' } as const;

function Result({ record }: { record: AgentTestRecordView }) {
  return (
    <Card className="soft-card" title="测试结果" data-testid="test-result">
      <Flex vertical gap={12}>
        <Flex gap={8} wrap align="center">
          <Tag color={record.passed ? 'green' : 'red'} data-testid="test-passed">
            {record.passed ? '通过' : '未通过'}
          </Tag>
          <Tag>{AGENT_TEST_MODE_LABELS[record.mode]}</Tag>
          {record.simulated === true && <Tag color="orange">模拟结果（mock）</Tag>}
          {record.simulated === false && <Tag color="blue">真实结果（live）</Tag>}
          {record.simulated === null && record.response != null && <Tag>服务未声明模拟/真实</Tag>}
          <Typography.Text type="secondary">
            {fmt(record.createdAt)} · 耗时 {(record.durationMs / 1000).toFixed(1)} 秒 · 草稿版本{' '}
            {record.draftRevision}
          </Typography.Text>
        </Flex>
        {record.outdated && (
          <Alert type="warning" showIcon message="配置在测试之后有修改，结果已过期，请重新测试" />
        )}
        <List
          size="small"
          dataSource={record.items}
          renderItem={(item) => (
            <List.Item data-testid={`test-item-${item.id}`} data-status={item.status}>
              <Flex gap={8} align="flex-start" style={{ width: '100%' }}>
                {STATUS_ICON[item.status]}
                <Flex vertical style={{ flex: 1 }}>
                  <Typography.Text>
                    {item.name}
                    <Typography.Text type="secondary">
                      {' '}
                      · {STATUS_LABEL[item.status]}
                    </Typography.Text>
                  </Typography.Text>
                  {item.detail && (
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {item.detail}
                    </Typography.Text>
                  )}
                </Flex>
              </Flex>
            </List.Item>
          )}
        />
        <Collapse
          size="small"
          items={[
            {
              key: 'summary',
              label: '请求与结果摘要（已脱敏）',
              children: (
                <pre style={{ fontSize: 12, whiteSpace: 'pre-wrap', margin: 0 }}>
                  {JSON.stringify({ request: record.request, response: record.response }, null, 2)}
                </pre>
              ),
            },
          ]}
        />
      </Flex>
    </Card>
  );
}

/** 接口测试（09 REQ-004）：契约测试通过后才能提交审核；样例调用只用于调试。 */
export function TestPanel({ agent }: { agent: AgentDetailView }) {
  const { message } = App.useApp();
  const tests = useAgentTests(agent.id);
  const run = useRunAgentTest(agent.id);
  const [mode, setMode] = useState<AgentTestMode>('contract');
  const [text, setText] = useState(() =>
    JSON.stringify(sampleInputFor((agent.draft as { inputSchema?: unknown }).inputSchema), null, 2),
  );
  const [error, setError] = useState<string | null>(null);
  const [latest, setLatest] = useState<AgentTestRecordView | null>(null);
  useEffect(() => setLatest(null), [agent.id]);

  if (tests.isLoading) return <Loading />;
  if (tests.isError) return <ErrorState error={tests.error} onRetry={() => void tests.refetch()} />;
  const records = tests.data ?? [];
  const shown = latest ?? records[0] ?? null;
  const editable = agent.status !== 'DISABLED';

  const start = () => {
    let input: unknown;
    try {
      input = JSON.parse(text);
    } catch {
      setError('样例输入不是合法 JSON');
      return;
    }
    const parsed = runAgentTestSchema.safeParse({ mode, input });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? '样例输入不合法');
      return;
    }
    setError(null);
    run.mutate(parsed.data, {
      onSuccess: (r) => {
        setLatest(r);
        if (r.passed) message.success('接口测试通过');
        else message.warning('接口测试未通过，请查看逐项结果');
      },
      onError: (err) => message.error(errorMessage(err)),
    });
  };

  return (
    <Flex vertical gap={16}>
      <Card className="soft-card" title="接口测试">
        <Flex vertical gap={12}>
          <Typography.Text type="secondary">
            平台会用你在「接入」中保存的凭据真实调用服务，检查健康、鉴权、输入输出
            Schema、超时、错误结构、
            幂等与异步状态。需要先完成归属验证并配置凭据。契约测试通过后才能提交审核；请不要在样例输入中填写敏感数据。
          </Typography.Text>
          {editable && (
            <>
              <Radio.Group
                value={mode}
                onChange={(e) => setMode(e.target.value as AgentTestMode)}
                options={AGENT_TEST_MODES.map((m) => ({
                  value: m,
                  label: AGENT_TEST_MODE_LABELS[m],
                }))}
              />
              <Input.TextArea
                aria-label="样例输入"
                value={text}
                onChange={(e) => setText(e.target.value)}
                autoSize={{ minRows: 4, maxRows: 12 }}
                style={{ fontFamily: 'monospace' }}
                status={error ? 'error' : undefined}
              />
              {error && <Typography.Text type="danger">{error}</Typography.Text>}
              <Flex gap={12} align="center">
                <Button type="primary" loading={run.isPending} onClick={start}>
                  开始测试
                </Button>
                {run.isPending && (
                  <Typography.Text type="secondary">测试进行中，最长约 2 分钟…</Typography.Text>
                )}
              </Flex>
            </>
          )}
        </Flex>
      </Card>
      {shown && <Result record={shown} />}
      {records.length > 1 && (
        <Card className="soft-card" title="最近测试">
          <List
            size="small"
            dataSource={records}
            renderItem={(r) => (
              <List.Item>
                <Flex gap={8} align="center">
                  <Tag color={r.passed ? 'green' : 'red'}>{r.passed ? '通过' : '未通过'}</Tag>
                  <Typography.Text>{AGENT_TEST_MODE_LABELS[r.mode]}</Typography.Text>
                  <Typography.Text type="secondary">
                    {fmt(r.createdAt)} · 草稿版本 {r.draftRevision}
                    {r.outdated ? '（已过期）' : ''}
                  </Typography.Text>
                </Flex>
              </List.Item>
            )}
          />
        </Card>
      )}
    </Flex>
  );
}
