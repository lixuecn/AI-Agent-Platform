import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SESSION_KEY } from '../src/features/auth/session';
import { MARKET_KEY, useMarketAgent } from '../src/features/marketplace/api';
import { AgentDetail } from '../src/pages/market/AgentDetail';
import { Market } from '../src/pages/market/Market';

const CARD = {
  id: 'a1',
  name: '后面的服务',
  category: 'writing',
  capabilities: [{ id: 'text.copywrite', name: '文案写作' }],
  summary: '简介',
  tags: [],
  price: { mode: 'free', credits: 0 },
  health: 'HEALTHY',
  callable: true,
  rating: { value: null, sampleCount: 0, trusted: false, windowDays: 90 },
  successRate: { value: null, sampleCount: 0, trusted: false },
  executionMode: 'sync',
  p50Ms: null,
  developerName: 'dev',
  version: 1,
  publishedAt: new Date().toISOString(),
};

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe('12 CR 市场空页仍有游标', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('第一页为空但有下一页游标时不显示最终空状态，可继续查找到后面的服务', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/capabilities')) return json([]);
        if (url.includes('cursor=c1')) return json({ items: [CARD], nextCursor: null });
        return json({ items: [], nextCursor: 'c1' });
      }),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/agents']}>
          <Market />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const more = await screen.findByRole('button', { name: '继续查找' });
    expect(screen.queryByText('市场里还没有服务')).toBeNull();
    fireEvent.click(more);
    await waitFor(() => expect(screen.getByText('后面的服务')).toBeTruthy());
    expect(screen.queryByRole('button', { name: /继续查找|加载更多/ })).toBeNull();
  });
});

describe('12 CR 详情缓存隔离', () => {
  afterEach(() => vi.unstubAllGlobals());

  function Probe({ id }: { id: string }) {
    const { query: q } = useMarketAgent(id);
    return <div>{q.data ? q.data.name : q.fetchStatus}</div>;
  }

  it('会话查询失败（非 401）时不请求详情；会话确认后请求，卸载后详情不留在缓存', async () => {
    let sessionOk = false;
    const fetch = vi.fn(async (url: string) => {
      if (url.includes('/users/me'))
        return sessionOk
          ? json({ id: 'u1', email: 'u@example.com', roles: ['USER'] })
          : new Response(JSON.stringify({ code: 'INTERNAL', message: 'x', requestId: 'r' }), {
              status: 500,
            });
      return json({ ...CARD, name: '私有详情' });
    });
    vi.stubGlobal('fetch', fetch);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={qc}>
        <Probe id="a1" />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(qc.getQueryState(SESSION_KEY)?.status).toBe('error'));
    expect(fetch.mock.calls.some(([u]) => String(u).includes('/agents/'))).toBe(false);

    sessionOk = true;
    await qc.refetchQueries({ queryKey: SESSION_KEY });
    await screen.findByText('私有详情');
    view.unmount();
    await waitFor(() =>
      expect(qc.getQueryCache().findAll({ queryKey: [...MARKET_KEY, 'detail'] })).toHaveLength(0),
    );
  });
});

describe('12 CR2 详情页会话失败可重试', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('/users/me 返回 500：显示错误与重试；点击重试会话成功后显示详情', async () => {
    let sessionOk = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/users/me'))
          return sessionOk
            ? new Response(
                JSON.stringify({ code: 'UNAUTHENTICATED', message: 'x', requestId: 'r' }),
                {
                  status: 401,
                },
              )
            : new Response(
                JSON.stringify({ code: 'INTERNAL', message: '服务异常', requestId: 'r' }),
                {
                  status: 500,
                },
              );
        return json({
          ...CARD,
          name: '详情名称',
          description: 'd',
          inputFields: [],
          outputDescription: null,
          examples: [],
          timeoutSeconds: 60,
          dataPolicy: 'task-input-only',
          dataPolicyNote: null,
          developer: { displayName: 'dev', bio: null },
          reviews: {
            stats: {
              value: null,
              sampleCount: 0,
              trusted: false,
              windowDays: 90,
              refreshedAt: null,
            },
            items: [],
            nextCursor: null,
          },
        });
      }),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/agents/a1']}>
          <Routes>
            <Route path="/agents/:id" element={<AgentDetail />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const retry = await screen.findByRole('button', { name: /重\s*试/ });
    sessionOk = true;
    fireEvent.click(retry);
    expect(await screen.findByRole('heading', { name: '详情名称' })).toBeTruthy();
  });
});
