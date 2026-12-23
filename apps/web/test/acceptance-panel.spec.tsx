import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AcceptanceView, ReviewCaseView } from '@agent-studio/contracts';
import { AcceptancePanel } from '../src/features/reviews/AcceptancePanel';
import { useJob } from '../src/features/jobs/api';
import { acceptanceKey } from '../src/features/reviews/api';

const CASE: ReviewCaseView = {
  id: 'c1',
  runId: 'r1',
  kind: 'REJECTED',
  status: 'OPEN',
  reason: '内容与要求不符',
  expectation: null,
  overLimit: false,
  newRunId: null,
  createdAt: new Date().toISOString(),
  handledAt: null,
  handlerNote: null,
};

const view = (o: Partial<AcceptanceView> = {}): AcceptanceView => ({
  jobId: 'j1',
  runId: 'r1',
  canAccept: true,
  canReject: true,
  canRedo: false,
  partial: false,
  items: [],
  settleCredits: 110,
  serviceCredits: 100,
  platformFee: 10,
  releaseCredits: 90,
  heldCredits: 200,
  redoCredits: 110,
  redoUsed: 0,
  redoLimit: 2,
  case: null,
  history: [],
  ...o,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** 依次返回验收数据；记录所有请求 */
function stubServer(views: AcceptanceView[]) {
  let i = 0;
  const calls: { url: string; method: string; body?: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes('/acceptance')) return json(views[Math.min(i++, views.length - 1)]);
      if (url.includes('/redo')) return json({ jobId: 'j1', runId: 'r2' }, 202);
      return json({});
    }),
  );
  return calls;
}

function renderPanel(currentRunId: string | null, reviewing = true) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = (runId: string | null, rv: boolean) => (
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <AcceptancePanel jobId="j1" reviewing={rv} currentRunId={runId} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const r = render(ui(currentRunId, reviewing));
  /** 模拟任务详情刷新返回 */
  const detail = (runId: string | null, rv = true) => r.rerender(ui(runId, rv));
  return Object.assign(qc, { detail });
}

/** 确认框里的“重做”按钮（与触发按钮同名） */
const okButton = () =>
  waitFor(() => {
    const b = document.querySelector<HTMLButtonElement>('.ant-popconfirm-buttons .ant-btn-primary');
    expect(b).not.toBeNull();
    return b!;
  });

const gets = (calls: { url: string; method: string }[]) =>
  calls.filter((c) => c.url.includes('/acceptance') && c.method === 'GET').length;

describe('16 CR 第 2–4 轮：验收面板', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('R3-S01：执行不同但都可验收：刷新两边，同步前不显示任何操作', async () => {
    const calls = stubServer([view({ runId: 'r0' }), view({ runId: 'r1' })]);
    renderPanel('r1');
    await waitFor(() => expect(gets(calls)).toBeGreaterThanOrEqual(2));
    expect(await screen.findByTestId('accept')).toBeInTheDocument();
    expect(screen.queryByTestId('syncing')).not.toBeInTheDocument();
  });

  it('R3-S01：同一执行、不可验收且无处理单：刷新', async () => {
    const calls = stubServer([view({ canAccept: false, canReject: false }), view()]);
    renderPanel('r1');
    await waitFor(() => expect(gets(calls)).toBeGreaterThanOrEqual(2));
    expect(await screen.findByTestId('accept')).toBeInTheDocument();
  });

  it.each(['SETTLED', 'REFUNDED', 'ACCEPTED'] as const)(
    'R3-I01：首次加载前已被处理（处理单 %s）：任务详情仍待验收时刷新，不显示操作',
    async (status) => {
      const closed = view({
        canAccept: false,
        canReject: false,
        case: { ...CASE, status, kind: 'OVERDUE' },
      });
      const calls = stubServer([closed, closed]);
      const panel = renderPanel('r1');
      await waitFor(() => expect(gets(calls)).toBeGreaterThanOrEqual(2));
      expect(screen.getByTestId('syncing')).toBeInTheDocument();
      expect(screen.queryByTestId('accept')).not.toBeInTheDocument();
      // 任务详情刷新到已完成：一致，不再提示同步
      panel.detail('r1', false);
      await waitFor(() => expect(screen.queryByTestId('syncing')).not.toBeInTheDocument());
    },
  );

  it('R3-I02：验收数据已是新执行、任务详情仍是旧执行：不能确认，详情刷新后才可操作', async () => {
    const calls = stubServer([view({ runId: 'r2' })]);
    const panel = renderPanel('r1');
    expect(await screen.findByTestId('syncing')).toBeInTheDocument();
    expect(screen.queryByTestId('accept')).not.toBeInTheDocument();
    expect(screen.queryByTestId('reject')).not.toBeInTheDocument();
    panel.detail('r2');
    fireEvent.click(await screen.findByTestId('accept'));
    expect(await screen.findByTestId('confirm-settle')).toHaveTextContent('110');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('R3-I02：确认框打开期间任务详情切到别的执行：确认框关闭，不提交', async () => {
    const calls = stubServer([view()]);
    const panel = renderPanel('r1');
    fireEvent.click(await screen.findByTestId('accept'));
    expect(await screen.findByTestId('confirm-settle')).toHaveTextContent('110');
    panel.detail('r2');
    await waitFor(() => expect(screen.getByTestId('syncing')).toBeInTheDocument());
    // 确认框已关闭（jsdom 中关闭动画不会结束，判断进入关闭状态或已隐藏）
    const modal = screen.getByTestId('confirm-settle').closest('.ant-modal')!;
    await waitFor(() =>
      expect(
        modal.classList.contains('ant-zoom-leave') ||
          (modal.closest('.ant-modal-wrap') as HTMLElement).style.display === 'none',
      ).toBe(true),
    );
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('R3-S02：执行变化后重新打开拒绝框，上一轮填写的原因已清空', async () => {
    stubServer([view(), view({ runId: 'r2' })]);
    const panel = renderPanel('r1');
    fireEvent.click(await screen.findByTestId('reject'));
    const box = await screen.findByLabelText('拒绝原因');
    fireEvent.change(box, { target: { value: '上一轮交付的拒绝原因，内容不符' } });
    expect(box).toHaveValue('上一轮交付的拒绝原因，内容不符');
    panel.detail('r2');
    await act(() => panel.invalidateQueries({ queryKey: acceptanceKey('j1') }));
    await waitFor(() => expect(screen.queryByTestId('syncing')).not.toBeInTheDocument());
    fireEvent.click(await screen.findByTestId('reject'));
    expect(await screen.findByLabelText('拒绝原因')).toHaveValue('');
  });

  it('R4-I01 / R4-S01：任务详情请求慢于重试间隔也能收敛（重试不取消进行中的请求），一致后停止重试', async () => {
    let detailStarted = 0;
    let detailDone = 0;
    const acc = view({ runId: 'r2' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/acceptance')) return json(acc);
        detailStarted += 1;
        await new Promise((r) => setTimeout(r, 4_100));
        detailDone += 1;
        return json({ id: 'j1', status: 'REVIEWING', currentRunId: 'r2' });
      }),
    );
    // 挂载时不自动重新请求：详情请求只能由同步刷新发起（CR R5-S01）
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnMount: false } },
    });
    // 详情缓存里还是旧执行 r1
    qc.setQueryData(['jobs', 'detail', 'j1'], {
      id: 'j1',
      status: 'REVIEWING',
      currentRunId: 'r1',
    });
    function Page() {
      const job = useJob('j1');
      return (
        <AcceptancePanel
          jobId="j1"
          reviewing={job.data?.status === 'REVIEWING'}
          currentRunId={job.data?.currentRunId ?? null}
        />
      );
    }
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <Page />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByTestId('syncing')).toBeInTheDocument();
    await waitFor(() => expect(detailStarted).toBe(1));
    expect(await screen.findByTestId('accept', {}, { timeout: 9_000 })).toBeInTheDocument();
    expect(detailDone).toBeGreaterThanOrEqual(1);
    const started = detailStarted;
    await new Promise((r) => setTimeout(r, 3_500));
    expect(detailStarted).toBe(started);
  }, 20_000);

  it('R4-I02：同一人工处理单从超期变为拒绝：已打开的拒绝框关闭、拒绝入口隐藏，不提交', async () => {
    const overdue = view({ case: { ...CASE, kind: 'OVERDUE', status: 'MANUAL' } });
    const rejectedManual = view({
      canReject: false,
      case: { ...CASE, kind: 'REJECTED', status: 'MANUAL', overLimit: true },
    });
    const calls = stubServer([overdue, rejectedManual]);
    const qc = renderPanel('r1');
    fireEvent.click(await screen.findByTestId('reject'));
    const box = await screen.findByLabelText('拒绝原因');
    fireEvent.change(box, { target: { value: '另一个标签页之前填写的原因' } });
    expect(box).toHaveValue('另一个标签页之前填写的原因');
    const modal = screen.getByText('拒绝成果').closest('.ant-modal')!;
    expect(modal).not.toBeNull();
    await act(() => qc.invalidateQueries({ queryKey: acceptanceKey('j1') }));
    await waitFor(() => expect(screen.queryByTestId('reject')).not.toBeInTheDocument());
    await waitFor(() =>
      expect(
        modal.classList.contains('ant-zoom-leave') ||
          (modal.closest('.ant-modal-wrap') as HTMLElement).style.display === 'none',
      ).toBe(true),
    );
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('R4-S02：可重做的处理单在不一致期间也隐藏重做', async () => {
    stubServer([view({ runId: 'r2', canReject: false, canRedo: true, case: CASE })]);
    renderPanel('r1');
    expect(await screen.findByTestId('syncing')).toBeInTheDocument();
    expect(screen.queryByTestId('redo')).not.toBeInTheDocument();
    expect(screen.queryByTestId('accept')).not.toBeInTheDocument();
  });

  it('R4-S02：验收确认框打开后应结算金额变化：提交被拦截，不发请求并提示重新确认', async () => {
    const calls = stubServer([view(), view({ settleCredits: 120, releaseCredits: 80 })]);
    const qc = renderPanel('r1');
    fireEvent.click(await screen.findByTestId('accept'));
    const settle = await screen.findByTestId('confirm-settle');
    expect(settle).toHaveTextContent('110');
    await act(() => qc.invalidateQueries({ queryKey: acceptanceKey('j1') }));
    await waitFor(() => expect(gets(calls)).toBe(2));
    // 金额变化不改变 stamp，确认框仍开着、显示快照金额
    expect(settle).toHaveTextContent('110');
    fireEvent.click(settle.closest('.ant-modal')!.querySelector('.ant-btn-primary')!);
    expect(await screen.findByTestId('stale-error')).toHaveTextContent('交付已变化，请重新确认');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('R2-I03：首次加载一致时不额外刷新', async () => {
    const calls = stubServer([view()]);
    renderPanel('r1');
    await screen.findByTestId('accept');
    await new Promise((r) => setTimeout(r, 50));
    expect(gets(calls)).toBe(1);
  });

  it('R2-I02：重做确认框显示并提交打开时的快照；之后金额变化则不提交并提示重新确认', async () => {
    const rejected = { canAccept: true, canReject: false, canRedo: true, case: CASE };
    const calls = stubServer([view(rejected), view({ ...rejected, redoCredits: 150 })]);
    const qc = renderPanel('r1');
    fireEvent.click(await screen.findByTestId('redo'));
    expect(await screen.findByText(/重新冻结 110 积分/)).toBeInTheDocument();

    // 打开期间数据刷新：金额变了，但执行、处理单、可操作项不变（确认框不会被自动关闭）
    await act(() => qc.invalidateQueries({ queryKey: acceptanceKey('j1') }));
    await waitFor(() => expect(gets(calls)).toBe(2));
    expect(screen.getByText(/重新冻结 110 积分/)).toBeInTheDocument();

    fireEvent.click(await okButton());
    expect(await screen.findByTestId('stale-error')).toHaveTextContent('交付已变化，请重新确认');
    expect(calls.some((c) => c.url.includes('/redo'))).toBe(false);
  });

  it('R2-I02：重做确认框打开期间执行变化（新执行进入待验收）时自动关闭', async () => {
    const rejected = { canAccept: true, canReject: false, canRedo: true, case: CASE };
    const calls = stubServer([view(rejected), view({ runId: 'r2' })]);
    const qc = renderPanel('r1');
    fireEvent.click(await screen.findByTestId('redo'));
    expect(await screen.findByText(/重新冻结 110 积分/)).toBeInTheDocument();
    await act(() => qc.invalidateQueries({ queryKey: acceptanceKey('j1') }));
    await waitFor(() => expect(screen.queryByText(/重新冻结 110 积分/)).not.toBeInTheDocument());
    expect(calls.some((c) => c.url.includes('/redo'))).toBe(false);
  });

  it('打开确认框后数据一致：重做提交快照中的执行与冻结金额', async () => {
    const rejected = { canAccept: true, canReject: false, canRedo: true, case: CASE };
    const calls = stubServer([view(rejected)]);
    renderPanel('r1');
    fireEvent.click(await screen.findByTestId('redo'));
    fireEvent.click(await okButton());
    await waitFor(() => expect(calls.some((c) => c.url.includes('/redo'))).toBe(true));
    expect(calls.find((c) => c.url.includes('/redo'))!.body).toEqual({
      runId: 'r1',
      heldCredits: 110,
    });
  });
});

describe('18 REQ-007 人工处理意见', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('处理单经平台人工处理后，用户在验收面板看到处理结果与意见', async () => {
    const done = view({
      canAccept: false,
      canReject: false,
      case: {
        ...CASE,
        kind: 'OVERDUE',
        status: 'REFUNDED',
        reason: null,
        handledAt: new Date().toISOString(),
        handlerNote: '服务方超期未交付，全额退还',
      },
    });
    stubServer([done]);
    renderPanel('r1', false);
    const alert = await screen.findByTestId('review-case');
    expect(alert).toHaveTextContent('人工处理：全额退还');
    expect(alert).toHaveTextContent('平台处理意见：服务方超期未交付，全额退还');
  });
});
