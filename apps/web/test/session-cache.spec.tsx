import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JobListView, JobSummaryView, UserSummary } from '@agent-studio/contracts';
import {
  installSessionExpiryHandler,
  installSessionIdentityWatcher,
  SESSION_KEY,
  setSessionUser,
  useSession,
} from '../src/features/auth/session';
import { RequireAuth } from '../src/features/auth/guards';
import { api } from '../src/lib/api-client';
import { AppLayout } from '../src/layouts/AppLayout';
import { createQueryClient } from '../src/lib/query-client';
import { JobList } from '../src/pages/jobs/JobList';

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

const list = (title: string): JobListView => ({
  items: [
    {
      id: `job-${title}`,
      title,
      status: 'FAILED',
      currentRunStatus: 'FAILED',
      agentNames: [`${title} 的服务`],
      quotedTotalCredits: 10,
      budgetCredits: 20,
      createdAt: new Date().toISOString(),
    } as unknown as JobSummaryView,
  ],
  nextCursor: null,
  total: 1,
});

const PATH = '/jobs?status=FAILED&from=2026-12-01&to=2026-12-03';

describe('17 CR S2：换账号后任务列表不沿用上一个用户的缓存', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('A 的列表已缓存，重置密码后 B 登录、B 的请求挂起期间不显示 A 的任务', async () => {
    let who = 'A';
    let hold = false;
    const pending: (() => void)[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (!url.includes('/jobs')) return new Response('null', { status: 200 });
        const body = list(who === 'A' ? 'A 的任务' : 'B 的任务');
        if (hold) await new Promise<void>((r) => pending.push(r));
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(SESSION_KEY, user('A'));
    const view = () => (
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[PATH]}>
          <JobList />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const r = render(view());
    expect(await screen.findByText('A 的任务')).toBeInTheDocument();
    r.unmount();

    // 重置密码（置空会话）→ B 登录，均不整页刷新；B 的列表请求挂起
    act(() => setSessionUser(qc, null));
    act(() => setSessionUser(qc, user('B')));
    who = 'B';
    hold = true;
    render(view());
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('A 的任务')).not.toBeInTheDocument();
    expect(screen.queryByText('A 的任务 的服务')).not.toBeInTheDocument();
    hold = false;
    pending.splice(0).forEach((f) => f());
    expect(await screen.findByText('B 的任务')).toBeInTheDocument();
  });

  it('同一用户刷新登录状态（如修改资料）不清缓存；公开数据始终保留', () => {
    const qc = new QueryClient();
    qc.setQueryData(SESSION_KEY, user('A'));
    qc.setQueryData(['jobs', 'list', {}], list('A 的任务'));
    qc.getQueryCache().build(qc, { queryKey: ['market'], meta: { public: true } });
    qc.setQueryData(['market'], 'public');

    setSessionUser(qc, user('A'));
    expect(qc.getQueryData(['jobs', 'list', {}])).toBeDefined();

    setSessionUser(qc, user('B'));
    expect(qc.getQueryData(['jobs', 'list', {}])).toBeUndefined();
    expect(qc.getQueryData(['market'])).toBe('public');
    expect(qc.getQueryData(SESSION_KEY)).toMatchObject({ id: 'B' });
  });

  it('S3：会话重新获取直接返回 B（其他标签页换号，无 401、无显式登录），A 的任务缓存被清除', async () => {
    let who = 'A';
    let hold = false;
    const pending: (() => void)[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/users/me'))
          return new Response(JSON.stringify(user(who)), { status: 200 });
        if (!url.includes('/jobs')) return new Response('null', { status: 200 });
        const body = list(who === 'A' ? 'A 的任务' : 'B 的任务');
        if (hold) await new Promise<void>((r) => pending.push(r));
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const stop = installSessionIdentityWatcher(qc);
    function Who() {
      const { user: u } = useSession();
      return <span data-testid="who">{u?.id ?? '-'}</span>;
    }
    const view = (withList: boolean) => (
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[PATH]}>
          <Who />
          {withList && <JobList />}
        </MemoryRouter>
      </QueryClientProvider>
    );
    const r = render(view(true));
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('A'));
    expect(await screen.findByText('A 的任务')).toBeInTheDocument();
    r.rerender(view(false));

    // 其他标签页换成 B：会话重新获取成功返回 B
    who = 'B';
    hold = true;
    await act(() => qc.invalidateQueries({ queryKey: SESSION_KEY }));
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('B'));
    expect(qc.getQueriesData({ queryKey: ['jobs'] })).toEqual([]);

    r.rerender(view(true));
    expect(screen.queryByText('A 的任务')).not.toBeInTheDocument();
    hold = false;
    pending.splice(0).forEach((f) => f());
    expect(await screen.findByText('B 的任务')).toBeInTheDocument();
    stop();
  });

  it('S3：首次确认会话与同一用户重新获取不清缓存', async () => {
    const qc = new QueryClient();
    const stop = installSessionIdentityWatcher(qc);
    qc.setQueryData(['jobs', 'list', {}], list('A 的任务'));
    qc.setQueryData(SESSION_KEY, user('A'));
    await new Promise((r) => setTimeout(r, 10));
    expect(qc.getQueryData(['jobs', 'list', {}])).toBeDefined();
    qc.setQueryData(SESSION_KEY, user('A'));
    await new Promise((r) => setTimeout(r, 10));
    expect(qc.getQueryData(['jobs', 'list', {}])).toBeDefined();
    qc.setQueryData(SESSION_KEY, user('B'));
    await new Promise((r) => setTimeout(r, 10));
    expect(qc.getQueryData(['jobs', 'list', {}])).toBeUndefined();
    stop();
  });

  it('S3-1 + G5：任务列表持续挂载，聚焦时会话重取为 B（生产 QueryClient 配置），页面不再显示 A 的任务', async () => {
    let who = 'A';
    let hold = false;
    const pending: (() => void)[] = [];
    const me = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/users/me')) {
          me();
          return new Response(JSON.stringify(user(who)), { status: 200 });
        }
        if (!url.includes('/jobs')) return new Response('null', { status: 200 });
        const body = list(who === 'A' ? 'A 的任务' : 'B 的任务');
        if (hold) await new Promise<void>((r) => pending.push(r));
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    const qc = createQueryClient();
    const stop = installSessionIdentityWatcher(qc);
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[PATH]}>
          <RequireAuth>
            <JobList />
          </RequireAuth>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('A 的任务')).toBeInTheDocument();
    expect(me).toHaveBeenCalledTimes(1);

    // 其他标签页换成 B；本页失焦后重新聚焦（未卸载任何组件）
    who = 'B';
    hold = true;
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    await waitFor(() => expect(me).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText('A 的任务')).not.toBeInTheDocument());
    expect(screen.queryByText('A 的任务 的服务')).not.toBeInTheDocument();
    hold = false;
    pending.splice(0).forEach((f) => f());
    expect(await screen.findByText('B 的任务')).toBeInTheDocument();
    act(() => focusManager.setFocused(undefined));
    stop();
  });

  /** /users/me 按队列逐个应答（可挂起），忽略 signal：即使 HTTP 未被中止，旧响应也不能生效 */
  function stubMe() {
    const replies: { status: number; body: unknown }[] = [];
    const held: (() => void)[] = [];
    let hold = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (!url.includes('/users/me')) return new Response('null', { status: 200 });
        const r = replies.shift() ?? { status: 401, body: { code: 'UNAUTHENTICATED' } };
        if (hold) await new Promise<void>((res) => held.push(res));
        return new Response(JSON.stringify(r.body), { status: r.status });
      }),
    );
    return {
      next: (status: number, body: unknown) => replies.push({ status, body }),
      hold: (v: boolean) => {
        hold = v;
      },
      release: () => held.splice(0).forEach((f) => f()),
    };
  }

  function Who() {
    const { user: u } = useSession();
    return <span data-testid="who">{u?.id ?? 'guest'}</span>;
  }

  it('G6：游客聚焦发出的会话请求挂起，期间 B 登录；旧请求晚到的 401 不清掉 B', async () => {
    const me = stubMe();
    const qc = createQueryClient();
    installSessionExpiryHandler(qc);
    const stop = installSessionIdentityWatcher(qc);
    me.next(401, { code: 'UNAUTHENTICATED' });
    render(
      <QueryClientProvider client={qc}>
        <Who />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('guest'));

    me.hold(true);
    me.next(401, { code: 'UNAUTHENTICATED' });
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2));
    act(() => setSessionUser(qc, user('B')));
    me.release();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId('who')).toHaveTextContent('B');
    expect(qc.getQueryData(SESSION_KEY)).toMatchObject({ id: 'B' });
    act(() => focusManager.setFocused(undefined));
    stop();
  });

  it('G6：A 聚焦发出的会话请求挂起，期间重置密码清空会话；旧请求晚到的 A 不恢复', async () => {
    const me = stubMe();
    const qc = createQueryClient();
    installSessionExpiryHandler(qc);
    const stop = installSessionIdentityWatcher(qc);
    me.next(200, user('A'));
    render(
      <QueryClientProvider client={qc}>
        <Who />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('A'));

    me.hold(true);
    me.next(200, user('A'));
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2));
    act(() => setSessionUser(qc, null));
    me.release();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId('who')).toHaveTextContent('guest');
    expect(qc.getQueryData(SESSION_KEY)).toBeNull();
    act(() => focusManager.setFocused(undefined));
    stop();
  });

  it('G7：同一账号聚焦校验失败（5xx）不卸载页面，未提交内容保留；恢复后提示消失', async () => {
    const me = stubMe();
    const qc = createQueryClient();
    qc.setQueryDefaults(SESSION_KEY, { retry: false });
    const stop = installSessionIdentityWatcher(qc);
    me.next(200, user('A'));
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/x']}>
          <RequireAuth>
            <input data-testid="draft" defaultValue="" />
          </RequireAuth>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const draft = (await screen.findByTestId('draft')) as HTMLInputElement;
    fireEvent.change(draft, { target: { value: 'unsaved' } });

    me.next(500, { code: 'INTERNAL_ERROR', message: 'down' });
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    expect(await screen.findByTestId('session-check-failed')).toBeInTheDocument();
    expect((screen.getByTestId('draft') as HTMLInputElement).value).toBe('unsaved');

    me.next(200, user('A'));
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    await waitFor(() =>
      expect(screen.queryByTestId('session-check-failed')).not.toBeInTheDocument(),
    );
    expect((screen.getByTestId('draft') as HTMLInputElement).value).toBe('unsaved');
    act(() => focusManager.setFocused(undefined));
    stop();
  });

  it('G8：完整页头 A → B → 游客，通知铃只显示当前账号的未读数，旧账号的不残留', async () => {
    let who: string | null = 'A';
    const unread: Record<string, number> = { A: 7, B: 2 };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/users/me'))
          return who
            ? new Response(JSON.stringify(user(who)), { status: 200 })
            : new Response(JSON.stringify({ code: 'UNAUTHENTICATED' }), { status: 401 });
        if (url.includes('/notifications'))
          return new Response(JSON.stringify({ items: [], unread: unread[who ?? ''] ?? 0 }), {
            status: 200,
          });
        return new Response('null', { status: 200 });
      }),
    );
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const qc = createQueryClient();
    installSessionExpiryHandler(qc);
    const stop = installSessionIdentityWatcher(qc);
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route element={<AppLayout />}>
              <Route index element={<span>home</span>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const bells = () => screen.queryAllByTestId('notifications');
    await waitFor(() => expect(bells()).toHaveLength(1));
    await waitFor(() => expect(bells()[0]).toHaveTextContent('7'));

    who = 'B';
    await act(() => qc.invalidateQueries({ queryKey: SESSION_KEY }));
    await waitFor(() => expect(bells()[0]).toHaveTextContent('2'));
    expect(bells()).toHaveLength(1);

    who = null;
    await act(() => qc.invalidateQueries({ queryKey: SESSION_KEY }));
    await waitFor(() => expect(bells()).toHaveLength(0));
    expect(errors.mock.calls.some((c) => String(c[0]).includes('same key'))).toBe(false);
    errors.mockRestore();
    stop();
  });

  it('F1：会话请求在途时普通接口返回 401，旧会话请求晚到的 A 不恢复已失效的会话', async () => {
    const me = stubMe();
    const qc = createQueryClient();
    installSessionExpiryHandler(qc);
    const stop = installSessionIdentityWatcher(qc);
    me.next(200, user('A'));
    render(
      <QueryClientProvider client={qc}>
        <Who />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('A'));

    me.hold(true);
    me.next(200, user('A'));
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2));
    // 普通业务接口 401 → 全局失效处理
    vi.mocked(fetch).mockImplementationOnce(
      async () => new Response(JSON.stringify({ code: 'UNAUTHENTICATED' }), { status: 401 }),
    );
    await act(() => api.get('/jobs').catch(() => undefined));
    me.release();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId('who')).toHaveTextContent('guest');
    act(() => focusManager.setFocused(undefined));
    stop();
  });
});
