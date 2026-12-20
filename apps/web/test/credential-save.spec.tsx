import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CredentialView } from '@agent-studio/contracts';
import { SESSION_KEY } from '../src/features/auth/session';
import { REGISTRY_KEY, useSaveCredential } from '../src/features/registry/api';
import { ApiError } from '../src/lib/api-client';

const SECRET = 'plaintext-secret-should-not-stay-9876';
const USER = { id: 'u1', email: 'dev@example.com', roles: ['USER', 'DEVELOPER'] };
const VIEW: CredentialView = {
  credentialRef: 'c1',
  host: 'agent.example.com',
  authType: 'bearer',
  status: 'ACTIVE',
  revision: 1,
  maskedTail: '9876',
  hostConfigured: true,
  updatedAt: new Date().toISOString(),
};

function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(SESSION_KEY, USER);
  qc.setQueryData([...REGISTRY_KEY, 'u1', 'credential', 'a1', 3], null);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useSaveCredential('a1'), { wrapper });
  return { qc, save: result.current };
}

/** 整个查询缓存与 mutation 缓存序列化后都不能出现明文。 */
function cacheText(qc: QueryClient) {
  return JSON.stringify([
    qc
      .getQueryCache()
      .getAll()
      .map((q) => [q.queryKey, q.state]),
    qc
      .getMutationCache()
      .getAll()
      .map((m) => m.state),
  ]);
}

afterEach(() => vi.unstubAllGlobals());

describe('08 凭据写入（CR：明文不留在缓存、携带修订号）', () => {
  it('成功：请求携带 expectedRevision，缓存只更新为视图，不含明文', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(VIEW), { status: 201 }));
    vi.stubGlobal('fetch', fetch);
    const { qc, save } = setup();
    await act(() => save(SECRET, 0, 'agent.example.com'));
    expect(JSON.parse(fetch.mock.calls[0]![1].body as string)).toEqual({
      authType: 'bearer',
      secret: SECRET,
      expectedRevision: 0,
      expectedHost: 'agent.example.com',
    });
    // 不按前缀写入（其他草稿版本可能是别的主机），统一失效重新读取
    expect(qc.getQueryState([...REGISTRY_KEY, 'u1', 'credential', 'a1', 3])?.isInvalidated).toBe(
      true,
    );
    expect(qc.getMutationCache().getAll()).toHaveLength(0);
    expect(cacheText(qc)).not.toContain(SECRET);
  });

  it('冲突 409：抛出错误并让凭据视图与 Agent 详情失效重新读取，缓存仍不含明文', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ code: 'CONFLICT', message: '已变更', requestId: 'r' }), {
          status: 409,
        }),
      ),
    );
    const { qc, save } = setup();
    qc.setQueryData([...REGISTRY_KEY, 'u1', 'agent', 'a1'], { id: 'a1' });
    const err = await act(() => save(SECRET, 1, 'agent.example.com').catch((e: unknown) => e));
    expect(err).toBeInstanceOf(ApiError);
    expect(qc.getQueryState([...REGISTRY_KEY, 'u1', 'credential', 'a1', 3])?.isInvalidated).toBe(
      true,
    );
    expect(qc.getQueryState([...REGISTRY_KEY, 'u1', 'agent', 'a1'])?.isInvalidated).toBe(true);
    expect(cacheText(qc)).not.toContain(SECRET);
  });
});
