import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConsumerStats, UserSummary } from '@agent-studio/contracts';
import { SESSION_KEY } from '../src/features/auth/session';
import { Dashboard } from '../src/pages/dashboard/Dashboard';

const user = (id: string): UserSummary =>
  ({
    id,
    email: `${id}@example.com`,
    nickname: id,
    avatarUrl: null,
    roles: ['USER'],
    status: 'ACTIVE',
    createdAt: new Date().toISOString(),
  }) as unknown as UserSummary;

const stats = (failed: number, artifact: string): ConsumerStats => ({
  view: 'consumer',
  range: { from: new Date().toISOString(), to: new Date().toISOString() },
  jobs: {
    total: failed,
    byBucket: {
      QUEUED: 0,
      RUNNING: 0,
      WAITING_EXTERNAL: 0,
      REVIEWING: 0,
      COMPLETED: 0,
      FAILED: failed,
      CANCELLED: 0,
      DISPUTED: 0,
    },
  },
  pendingReview: 0,
  credits: { available: 1000, held: 0, settled: 0 },
  recentArtifacts: [
    {
      id: 'a1',
      name: artifact,
      type: 'text',
      mimeType: 'text/plain',
      jobId: 'j1',
      jobTitle: `${artifact} 的任务`,
      createdAt: new Date().toISOString(),
    },
  ],
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

/** 统计接口：按回调返回，可挂起直到手动放行 */
function stubStats(reply: (url: string) => ConsumerStats) {
  const pending: (() => void)[] = [];
  let hold = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (!url.includes('/dashboard/stats')) return json(null);
      const body = reply(url);
      if (hold) await new Promise<void>((r) => pending.push(r));
      return json(body);
    }),
  );
  return {
    hold: (v: boolean) => {
      hold = v;
    },
    release: () => pending.splice(0).forEach((r) => r()),
  };
}

let navigate: (to: string) => void = () => {};
function Nav() {
  navigate = useNavigate();
  return null;
}

function renderAt(qc: QueryClient, path: string) {
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Nav />
        <Routes>
          <Route path="/dashboard" element={<Dashboard />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('17 CR 第 1 轮：工作台页面', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('S1：同一 QueryClient 中换账号，新用户数据到达前不显示上一个用户的数据', async () => {
    let who = 'A';
    const server = stubStats(() => (who === 'A' ? stats(2, 'A 的成果') : stats(5, 'B 的成果')));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(SESSION_KEY, user('A'));
    renderAt(qc, '/dashboard');
    expect(await screen.findByText('A 的成果')).toBeInTheDocument();

    // 换成 B（例如重置密码后登录另一个账号，页面未整页刷新），B 的请求挂起
    who = 'B';
    server.hold(true);
    act(() => qc.setQueryData(SESSION_KEY, user('B')));
    await waitFor(() => expect(screen.queryByText('A 的成果')).not.toBeInTheDocument());
    expect(screen.queryByTestId('card-job-FAILED')).not.toBeInTheDocument();
    server.release();
    expect(await screen.findByText('B 的成果')).toBeInTheDocument();
    expect(screen.getByTestId('card-job-FAILED')).toHaveTextContent('5');
  });

  it('G1：切换日期范围、新数字到达前卡片不可跳转；到达后链接带新范围', async () => {
    // 起始日在 12 月（本地时间）的范围返回 1，否则 2
    const server = stubStats((url) =>
      new Date(new URL(url, 'http://x').searchParams.get('from')!).getMonth() === 11
        ? stats(1, '成果')
        : stats(2, '成果'),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(SESSION_KEY, user('A'));
    renderAt(qc, '/dashboard?from=2026-11-01&to=2026-11-30');
    const card = await screen.findByTestId('card-job-FAILED');
    expect(card).toHaveTextContent('2');
    expect(card.closest('a')).toHaveAttribute(
      'href',
      '/jobs?status=FAILED&from=2026-11-01&to=2026-11-30',
    );

    server.hold(true);
    act(() => navigate('/dashboard?from=2026-12-01&to=2026-12-03'));
    // 仍显示旧数字（半透明），但不可跳转
    await waitFor(() =>
      expect(screen.getByTestId('dashboard-consumer')).toHaveAttribute('aria-busy', 'true'),
    );
    expect(screen.getByTestId('card-job-FAILED')).toHaveTextContent('2');
    expect(screen.getByTestId('card-job-FAILED').closest('a')).toBeNull();

    server.release();
    await waitFor(() => expect(screen.getByTestId('card-job-FAILED')).toHaveTextContent('1'));
    expect(screen.getByTestId('card-job-FAILED').closest('a')).toHaveAttribute(
      'href',
      '/jobs?status=FAILED&from=2026-12-01&to=2026-12-03',
    );
  });
});
