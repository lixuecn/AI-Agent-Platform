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

function webhookView(o: Record<string, unknown> = {}) {
  return {
    webhookUrl: 'https://platform.example.com/api/v1/webhooks/agent/a1',
    version: 0,
    current: null,
    previous: null,
    ...o,
  };
}

function renderPanel(viewHost: string) {
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith('/credentials'))
      return new Response(JSON.stringify(credentialView(viewHost)), { status: 200 });
    if (url.endsWith('/webhook-secret'))
      return new Response(JSON.stringify(webhookView()), { status: 200 });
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

describe('20 回调签名密钥卡片', () => {
  function renderWebhook(view: Record<string, unknown>, created?: Record<string, unknown>) {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/webhook-secret') && init?.method === 'POST')
        return new Response(JSON.stringify(created), { status: 201 });
      if (url.endsWith('/webhook-secret'))
        return new Response(JSON.stringify(webhookView(view)), { status: 200 });
      if (url.endsWith('/credentials')) return new Response('', { status: 200 });
      return new Response(
        JSON.stringify({ host: null, status: 'NONE', challenge: null }),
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
      draft: {},
    } as unknown as AgentDetailView;
    render(
      <QueryClientProvider client={qc}>
        <App>
          <AccessPanel agent={agent} />
        </App>
      </QueryClientProvider>,
    );
    return { fetch, qc };
  }

  it('显示回调地址；生成后明文只在弹窗中出现一次，关闭后从页面清除，且不进入查询缓存', async () => {
    const secret = 'whsec_PLAINTEXT_only_once_abcdefghijklmnopqrstu';
    const { fetch, qc } = renderWebhook(
      {},
      {
        ...webhookView({ version: 1 }),
        current: { version: 1, maskedTail: 'rstu', createdAt: new Date().toISOString() },
        secret,
      },
    );
    expect(await screen.findByTestId('webhook-url')).toHaveTextContent(
      'https://platform.example.com/api/v1/webhooks/agent/a1',
    );
    expect(screen.getByTestId('webhook-none')).toBeInTheDocument();
    screen.getByRole('button', { name: /生成密钥/ }).click();
    expect(await screen.findByTestId('webhook-secret-plain')).toHaveTextContent(secret);
    const post = fetch.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === 'POST');
    expect(JSON.parse(String((post![1] as RequestInit).body))).toEqual({ expectedVersion: 0 });
    expect(JSON.stringify(qc.getQueryCache().getAll().map((q) => q.state.data))).not.toContain(
      secret,
    );
    expect(JSON.stringify(qc.getMutationCache().getAll())).not.toContain(secret);
    screen.getByRole('button', { name: /我已保存/ }).click();
    await waitFor(() => expect(document.body.innerHTML).not.toContain(secret));
  });

  it('已有密钥：显示掩码与宽限期内的旧密钥，提供轮换', async () => {
    renderWebhook({
      version: 2,
      current: { version: 2, maskedTail: 'NEW1', createdAt: new Date().toISOString() },
      previous: { version: 1, maskedTail: 'OLD1', validUntil: new Date().toISOString() },
    });
    expect(await screen.findByTestId('webhook-mask')).toHaveTextContent('NEW1');
    expect(screen.getByTestId('webhook-previous')).toHaveTextContent('OLD1');
    expect(screen.getByRole('button', { name: /轮换密钥/ })).toBeInTheDocument();
  });
});
