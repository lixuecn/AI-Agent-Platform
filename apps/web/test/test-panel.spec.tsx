import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import { App } from 'antd';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentDetailView, AgentTestRecordView } from '@agent-studio/contracts';
import { SESSION_KEY } from '../src/features/auth/session';
import { TestPanel } from '../src/pages/developer/agents/TestPanel';

const USER = { id: 'u1', email: 'dev@example.com', roles: ['USER', 'DEVELOPER'] };

const record = (o: Partial<AgentTestRecordView>): AgentTestRecordView => ({
  id: 'r1',
  mode: 'contract',
  passed: false,
  simulated: null,
  draftRevision: 2,
  outdated: false,
  durationMs: 20_000,
  items: [
    { id: 'async.status', name: '状态查询格式', status: 'passed' },
    { id: 'async.terminal', name: '异步任务在 300 秒内完成', status: 'pending' },
    { id: 'output.schema', name: '输出符合 outputSchema 与允许的产物类型', status: 'pending' },
  ],
  request: {},
  response: null,
  createdAt: '2026-12-25T00:00:00.000Z',
  e2eStatus: 'PENDING',
  e2eDeadline: '2026-12-25T00:05:00.000Z',
  ...o,
});

function renderPanel(responses: AgentTestRecordView[][]) {
  let call = 0;
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith('/tests')) {
      const body = responses[Math.min(call, responses.length - 1)];
      call += 1;
      return new Response(JSON.stringify(body), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  });
  vi.stubGlobal('fetch', fetch);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(SESSION_KEY, USER);
  const agent = {
    id: 'a1',
    status: 'DRAFT',
    draftRevision: 2,
    draft: { inputSchema: {} },
  } as unknown as AgentDetailView;
  render(
    <QueryClientProvider client={qc}>
      <App>
        <TestPanel agent={agent} />
      </App>
    </QueryClientProvider>,
  );
  return fetch;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('09 长任务支持：测试面板', () => {
  it('端到端等待中：显示“等待结果”与等待中的逐项，不显示为未通过', async () => {
    renderPanel([[record({})]]);
    const result = await screen.findByTestId('test-result');
    expect(within(result).getByTestId('test-passed')).toHaveTextContent('等待结果');
    expect(within(result).queryByText('未通过')).toBeNull();
    expect(screen.getByTestId('test-e2e-pending')).toHaveTextContent('异步任务仍在执行');
    expect(screen.getByTestId('test-item-async.terminal')).toHaveAttribute(
      'data-status',
      'pending',
    );
    expect(screen.getByTestId('test-item-async.terminal')).toHaveTextContent('等待中');
  });

  it('等待中每 5 秒刷新，端到端完成后显示最终结论', async () => {
    const fetch = renderPanel([
      [record({})],
      [
        record({
          passed: true,
          e2eStatus: 'PASSED',
          e2eDeadline: null,
          items: [
            { id: 'async.status', name: '状态查询格式', status: 'passed' },
            { id: 'async.terminal', name: '异步任务在 300 秒内完成', status: 'passed' },
          ],
        }),
      ],
    ]);
    await screen.findByTestId('test-e2e-pending');
    await waitFor(() => expect(screen.getByTestId('test-passed')).toHaveTextContent('通过'), {
      timeout: 8000,
    });
    expect(screen.queryByTestId('test-e2e-pending')).toBeNull();
    expect(fetch.mock.calls.filter(([u]) => String(u).endsWith('/tests')).length).toBe(2);
  }, 10_000);
});
