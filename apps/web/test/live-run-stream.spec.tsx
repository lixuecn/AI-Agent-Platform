import { render, screen, within } from '@testing-library/react';
import { App } from 'antd';
import { describe, expect, it } from 'vitest';
import type { RunEventView, RunView } from '@agent-studio/contracts';
import { LiveRunPanel } from '../src/features/runs/LiveRunPanel';

const node = (o: Record<string, unknown> = {}) => ({
  id: 'n1',
  nodeKey: 'main',
  status: 'WAITING_EXTERNAL',
  processingArtifacts: false,
  label: null,
  agentName: '流式服务',
  version: 1,
  required: true,
  errorCode: null,
  errorMessage: null,
  outputText: null,
  simulated: null,
  invocation: null,
  ...o,
});

const run = (n: ReturnType<typeof node>) =>
  ({
    id: 'r1',
    runNo: 1,
    status: 'WAITING_EXTERNAL',
    errorCode: null,
    errorMessage: null,
    externalMayStillRun: false,
    cost: { quotedTotal: 10, held: 10, holdStatus: 'HELD', settled: 0, released: 0 },
    nodes: [n],
    artifacts: [],
    workflow: null,
  }) as unknown as RunView;

const ev = (seq: number, type: string, payload: Record<string, unknown>): RunEventView =>
  ({ seq, type, payload, createdAt: new Date().toISOString() }) as RunEventView;

const events = [
  ev(1, 'invocation.accepted', { nodeId: 'main' }),
  ev(2, 'message.delta', { nodeId: 'main', text: '第一段，' }),
  ev(3, 'message.delta', { nodeId: 'main', text: '第二段' }),
  ev(4, 'message.delta_truncated', { nodeId: 'main', message: '超过上限' }),
];

const renderPanel = (r: RunView) =>
  render(
    <App>
      <LiveRunPanel run={r} events={events} stream="open" />
    </App>,
  );

describe('20 流式片段预览', () => {
  it('执行中：按节点拼接显示实时内容与超限提示；日志不逐条列出片段', () => {
    renderPanel(run(node()));
    const box = screen.getByTestId('node-stream');
    expect(box).toHaveTextContent('第一段，第二段');
    expect(box).toHaveTextContent('实时内容超过上限');
    const log = screen.getByTestId('event-log');
    expect(within(log).queryByText(/服务方推送的实时内容/)).toBeNull();
    expect(within(log).getByText(/实时内容超过上限/)).toBeInTheDocument();
  });

  it('节点完成、有最终输出后不再显示预览', () => {
    renderPanel(run(node({ status: 'SUCCEEDED', outputText: '最终结果' })));
    expect(screen.queryByTestId('node-stream')).toBeNull();
    expect(screen.getByTestId('node-output')).toHaveTextContent('最终结果');
  });
});
