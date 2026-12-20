import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { App } from 'antd';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentDetailView } from '@agent-studio/contracts';
import { SESSION_KEY } from '../src/features/auth/session';
import { AccessPanel } from '../src/pages/developer/agents/AccessPanel';

const USER = { id: 'u1', email: 'dev@example.com', roles: ['USER', 'DEVELOPER'] };

function credentialView(host: string) {
  return {
    credentialRef: 'c1',
    host,
    authType: 'bearer',
    status: 'ACTIVE',
    revision: 2,
    maskedTail: 'BBBB',
    hostConfigured: true,
    updatedAt: new Date().toISOString(),
  };
}

function renderPanel(viewHost: string) {
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith('/credentials'))
      return new Response(JSON.stringify(credentialView(viewHost)), { status: 200 });
    return new Response(
      JSON.stringify({
        host: 'a.example.com',
        status: 'VERIFIED',
        method: 'dns',
        verifiedAt: null,
        validUntil: null,
        challenge: null,
      }),
      { status: 200 },
    );
  });
  vi.stubGlobal('fetch', fetch);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(SESSION_KEY, USER);
  const agent = {
    id: 'a1',
    status: 'DRAFT',
    draftRevision: 3,
    draft: { executeUrl: 'https://a.example.com/run' },
  } as unknown as AgentDetailView;
  render(
    <QueryClientProvider client={qc}>
      <App>
        <AccessPanel agent={agent} />
      </App>
    </QueryClientProvider>,
  );
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe('08 凭据卡片：视图主机与页面主机一致才展示与操作（CR 第 2 轮）', () => {
  it('一致：显示掩码与撤销按钮', async () => {
    renderPanel('a.example.com');
    expect(await screen.findByTestId('credential-mask')).toHaveTextContent('BBBB');
    expect(screen.getByRole('button', { name: /撤销凭据/ })).toBeInTheDocument();
  });

  it('不一致：不显示另一主机的掩码，不提供替换与撤销，并触发刷新', async () => {
    const fetch = renderPanel('b.example.com');
    expect(await screen.findByTestId('credential-host-changed')).toBeInTheDocument();
    expect(screen.queryByTestId('credential-mask')).toBeNull();
    expect(screen.queryByRole('button', { name: /撤销凭据/ })).toBeNull();
    expect(screen.queryByLabelText('服务凭据')).toBeNull();
    const credentialCalls = () =>
      fetch.mock.calls.filter(([u]) => String(u).endsWith('/credentials')).length;
    await waitFor(() => expect(credentialCalls()).toBeGreaterThan(1));
  });
});
