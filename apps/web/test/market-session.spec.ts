import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installSessionExpiryHandler, SESSION_KEY } from '../src/features/auth/session';
import { api, setUnauthenticatedHandler } from '../src/lib/api-client';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('12 游客 401 不清除公开查询（CR 前自测发现）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setUnauthenticatedHandler(undefined);
  });

  it('/users/me 返回 401 时，正在请求的市场查询（meta.public）照常完成；用户数据仍被清除', async () => {
    const qc = new QueryClient();
    installSessionExpiryHandler(qc);
    qc.setQueryData(['credits', 'account', 'u1'], { balance: 1 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/users/me'))
          return json(401, { code: 'UNAUTHENTICATED', message: '请先登录', requestId: 'r' });
        await gate;
        return json(200, { items: [{ id: 'a1' }], nextCursor: null });
      }),
    );
    const observer = new QueryObserver(qc, {
      queryKey: ['market', 'list', { sort: 'recommended' }],
      queryFn: () => api.get('/agents'),
      meta: { public: true },
    });
    const unsubscribe = observer.subscribe(() => {});
    await expect(api.get('/users/me')).rejects.toMatchObject({ status: 401 });
    expect(qc.getQueryData(SESSION_KEY)).toBeNull();
    expect(qc.getQueryData(['credits', 'account', 'u1'])).toBeUndefined();
    release();
    await vi.waitFor(() => expect(observer.getCurrentResult().status).toBe('success'));
    expect(observer.getCurrentResult().data).toEqual({ items: [{ id: 'a1' }], nextCursor: null });
    unsubscribe();
  });
});
