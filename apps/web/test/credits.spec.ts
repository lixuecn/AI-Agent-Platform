import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installSessionExpiryHandler, SESSION_KEY } from '../src/features/auth/session';
import { CREDITS_KEY } from '../src/features/credits/api';
import { formatDelta } from '../src/features/credits/labels';
import { api, setUnauthenticatedHandler } from '../src/lib/api-client';

describe('03 积分缓存隔离（CR）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setUnauthenticatedHandler(undefined);
  });

  it('任意接口 401 时清空会话与积分缓存', async () => {
    const qc = new QueryClient();
    installSessionExpiryHandler(qc);
    qc.setQueryData(SESSION_KEY, { id: 'u1' });
    qc.setQueryData([...CREDITS_KEY, 'ledger', 'u1', { page: 1 }], { items: [{ id: 'x' }] });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ code: 'UNAUTHENTICATED', message: '请先登录', requestId: 'r' }),
          {
            status: 401,
          },
        ),
      ),
    );
    await expect(api.get('/credits/ledger')).rejects.toMatchObject({ status: 401 });
    expect(qc.getQueryData(SESSION_KEY)).toBeNull();
    expect(qc.getQueryCache().findAll({ queryKey: CREDITS_KEY })).toHaveLength(0);
  });
});

describe('积分格式化', () => {
  it('带符号的千分位变动，0 显示为 —', () => {
    expect(formatDelta(1000)).toBe('+1,000');
    expect(formatDelta(-25)).toBe('−25');
    expect(formatDelta(0)).toBe('—');
  });
});
