import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';
import type { AdminAgentDetail, Role, UserSummary } from '@agent-studio/contracts';
import { SESSION_KEY } from '../src/features/auth/session';
import { ADMIN_SECTIONS, visibleSections } from '../src/features/admin/sections';
import { PLACEHOLDER_ROUTES } from '../src/navigation';
import { routes } from '../src/router';

const user = (roles: Role[]): UserSummary =>
  ({
    id: `u-${roles.join('-')}`,
    email: 'admin@example.com',
    nickname: 'admin',
    avatarUrl: null,
    roles,
    status: 'ACTIVE',
    createdAt: new Date().toISOString(),
  }) as unknown as UserSummary;

const json = (body: unknown, status = 200) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

type Handler = (url: string, init?: RequestInit) => Response | undefined;
function stubFetch(handler: Handler) {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return handler(url, init) ?? json({ items: [], total: 0, page: 1, pageSize: 20 });
    }),
  );
  return calls;
}

/** 只渲染 /admin 路由（不含 AppLayout 页头），路由配置与正式环境相同 */
let qc: QueryClient;
function renderAdmin(roles: Role[], path: string, seed?: (qc: QueryClient) => void) {
  const admin = routes[0]!.children!.find((r) => r.path === '/admin')!;
  const router = createMemoryRouter([admin, { path: '*', element: <div>not-found</div> }], {
    initialEntries: [path],
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(SESSION_KEY, user(roles));
  seed?.(qc);
  render(
    <QueryClientProvider client={qc}>
      <AntApp>
        <RouterProvider router={router} />
      </AntApp>
    </QueryClientProvider>,
  );
  return router;
}

const menuLabels = () =>
  within(screen.getByRole('menu', { name: '管理后台菜单' }))
    .getAllByRole('menuitem')
    .map((el) => el.textContent);

describe('18 TASK-005 管理后台页面', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('/admin 不再是占位页', () => {
    expect(PLACEHOLDER_ROUTES.some((r) => r.path.startsWith('/admin'))).toBe(false);
  });

  it('菜单按角色显示（与接口权限矩阵一致）', () => {
    expect(visibleSections(['ADMIN']).map((s) => s.path)).toEqual(
      ADMIN_SECTIONS.map((s) => s.path),
    );
    expect(visibleSections(['REVIEWER']).map((s) => s.label)).toEqual(['开发者审核', 'Agent 审核']);
    expect(visibleSections(['OPERATOR']).map((s) => s.label)).toEqual([
      '执行查询',
      '未知结果',
      '健康',
      '告警',
    ]);
    expect(visibleSections(['USER', 'DEVELOPER'])).toEqual([]);
  });

  it('审核员进入 /admin 跳到第一个有权限的分区，菜单只有审核项', async () => {
    stubFetch(() => undefined);
    const router = renderAdmin(['USER', 'REVIEWER'], '/admin');
    await waitFor(() => expect(router.state.location.pathname).toBe('/admin/developers'));
    expect(menuLabels()).toEqual(['开发者审核', 'Agent 审核']);
  });

  it('直接访问无权限分区显示无权限，且不请求该分区接口', async () => {
    const calls = stubFetch(() => undefined);
    renderAdmin(['USER', 'OPERATOR'], '/admin/credits');
    expect(await screen.findByText('无权限')).toBeInTheDocument();
    expect(calls.some((c) => c.url.includes('/admin/credits'))).toBe(false);
  });

  it('普通用户访问 /admin 显示无权限', async () => {
    stubFetch(() => undefined);
    renderAdmin(['USER'], '/admin/runs');
    expect(await screen.findByText('无权限')).toBeInTheDocument();
    expect(screen.queryByRole('menu', { name: '管理后台菜单' })).not.toBeInTheDocument();
  });

  it('写操作必须填写理由：不足 5 个字符不提交；提交时去除首尾空白', async () => {
    const calls = stubFetch((url, init) => {
      if (url.includes('/admin/users?'))
        return json({
          items: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              email: 'bob@example.com',
              nickname: 'bob',
              roles: ['USER'],
              status: 'ACTIVE',
              developerStatus: null,
              createdAt: new Date().toISOString(),
            },
          ],
          total: 1,
          page: 1,
          pageSize: 20,
        });
      if (init?.method === 'POST') return new Response(null, { status: 204 });
      return undefined;
    });
    renderAdmin(['ADMIN'], '/admin/users');
    fireEvent.click(await screen.findByRole('button', { name: '停用' }));
    const dialog = await screen.findByRole('dialog');
    const reason = within(dialog).getByRole('textbox', { name: '理由' });

    fireEvent.change(reason, { target: { value: '  太短 ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '停 用' }));
    expect(await within(dialog).findByText('请填写理由（至少 5 个字符）')).toBeInTheDocument();
    expect(calls.some((c) => c.init?.method === 'POST')).toBe(false);

    fireEvent.change(reason, { target: { value: '  多次违规发布垃圾任务  ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '停 用' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.init?.method === 'POST')!;
    expect(post.url).toContain('/admin/users/11111111-1111-4111-8111-111111111111/disable');
    expect(JSON.parse(post.init!.body as string)).toEqual({ reason: '多次违规发布垃圾任务' });
  });

  it('写操作失败时保留弹窗与已填内容并显示错误与请求 ID', async () => {
    stubFetch((url, init) => {
      if (url.includes('/admin/alerts?'))
        return json([
          {
            kind: 'OUTBOX_FAILED',
            key: 'k1',
            title: '投递失败：rating',
            count: 3,
            lastAt: new Date().toISOString(),
            detail: {},
            acked: null,
          },
        ]);
      if (init?.method === 'POST')
        return json(
          { code: 'FORBIDDEN', message: '没有权限执行此操作', requestId: 'req-123' },
          403,
        );
      return undefined;
    });
    renderAdmin(['OPERATOR'], '/admin/alerts');
    fireEvent.click(await screen.findByRole('button', { name: '确认' }));
    const dialog = await screen.findByRole('dialog');
    const reason = within(dialog).getByRole('textbox', { name: '理由' });
    fireEvent.change(reason, { target: { value: '已人工补投完成' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确 认' }));
    expect(await within(dialog).findByTestId('admin-action-error')).toHaveTextContent('req-123');
    expect(reason).toHaveValue('已人工补投完成');
  });

  it('告警查询把 includeAcked 显式传为 false，起点只按日期传', async () => {
    const calls = stubFetch((url) => (url.includes('/admin/alerts?') ? json([]) : undefined));
    renderAdmin(['ADMIN'], '/admin/alerts?since=2026-12-01');
    await waitFor(() => expect(calls.some((c) => c.url.includes('/admin/alerts?'))).toBe(true));
    const url = new URL(calls.find((c) => c.url.includes('/admin/alerts?'))!.url, 'http://x');
    expect(url.searchParams.get('includeAcked')).toBe('false');
    expect(new Date(url.searchParams.get('since')!).getDate()).toBe(1);
  });

  // ───────────── 第二批 CR 第 1 轮回归 ─────────────

  const AGENT = '22222222-2222-4222-8222-222222222222';
  const agentDetail = (round: number) =>
    ({
      id: AGENT,
      name: '待审服务',
      status: 'IN_REVIEW',
      draftStatus: 'IN_REVIEW',
      currentVersion: null,
      health: 'UNKNOWN',
      healthHost: 'health.example.com',
      materials: {
        description: '生成文案',
        capabilityIds: ['text.copywrite'],
        inputSchema: { type: 'object', properties: { prompt: { type: 'string' } } },
      },
      draftRevision: round,
      reviewRound: round,
      reviewNote: null,
      disabledReason: null,
      publishBlockers: [],
      reviewDiff: { baseVersion: null, changedFields: null },
      latestTest: null,
      otherOwnershipClaims: 0,
      developer: {
        id: '33333333-3333-4333-8333-333333333333',
        displayName: '工作室',
        status: 'APPROVED',
      },
      ownership: { host: 'agent.example.com', state: 'VERIFIED' },
      // 与接口契约同步检查（19 CR A-I02）：契约字段变化时这里编译失败，而不是测试数据悄悄过期
    }) satisfies AdminAgentDetail;

  it('S-01：审核弹窗打开后服务被重新提交，不能用新版本号确认；审核资料展示能力、Schema、开发者与归属（不显示完整地址）', async () => {
    let round = 1;
    const calls = stubFetch((url) =>
      url.includes(`/admin/agents/${AGENT}`) ? json(agentDetail(round)) : undefined,
    );
    renderAdmin(['REVIEWER'], `/admin/agents?id=${AGENT}`);
    const detail = await screen.findByTestId('admin-agent-detail');
    expect(within(detail).getByTestId('review-capabilities')).toHaveTextContent('text.copywrite');
    expect(within(detail).getByTestId('review-input-schema')).toHaveTextContent('"prompt"');
    expect(within(detail).getByTestId('ownership-state')).toHaveTextContent('已验证');
    expect(detail).toHaveTextContent('工作室');
    expect(detail).not.toHaveTextContent('secret=1');

    const approve = await screen.findByRole('button', { name: '通 过' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);
    // 测试环境下 antd 的抽屉与弹窗共用同一个标题 ID，按标题文字定位弹窗
    const dialog = (await screen.findByText('通过发布审核')).closest<HTMLElement>(
      '[role="dialog"]',
    )!;
    expect(dialog).toHaveTextContent('第 1 轮');
    // 开发者驳回后重新提交：详情刷新为第 2 轮
    round = 2;
    await act(() => qc.invalidateQueries({ queryKey: ['admin', 'agents'] }));
    expect(await within(dialog).findByTestId('admin-action-blocked')).toHaveTextContent(
      '请关闭后重新查看再审核',
    );
    fireEvent.change(within(dialog).getByRole('textbox', { name: '审核意见' }), {
      target: { value: '资料齐全同意发布' },
    });
    const ok = within(dialog).getByRole('button', { name: '通 过' });
    expect(ok).toBeDisabled();
    fireEvent.click(ok);
    expect(calls.some((c) => c.init?.method === 'POST')).toBe(false);
  });

  it('S-02：切换查询用户后不显示上一用户的流水；冲正确认框显示用户与流水 ID', async () => {
    const A = '44444444-4444-4444-8444-444444444444';
    const B = '55555555-5555-4555-8555-555555555555';
    let releaseB: () => void = () => {};
    const ledger = (id: string, reason: string) => ({
      items: [
        {
          id,
          type: 'ADMIN_ADJUST',
          deltaAvailable: 30,
          deltaHeld: 0,
          jobId: null,
          reason,
          createdAt: new Date().toISOString(),
        },
      ],
      total: 1,
      page: 1,
      pageSize: 20,
    });
    stubFetch((url) => {
      if (url.includes(`userId=${A}`))
        return json(ledger('66666666-6666-4666-8666-666666666666', 'A 的补偿'));
      return undefined;
    });
    const fetchMock = globalThis.fetch as unknown as Mock<
      (url: string, init?: RequestInit) => Promise<Response>
    >;
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes(`userId=${B}`)) {
        await new Promise<void>((r) => (releaseB = r));
        return json(ledger('77777777-7777-4777-8777-777777777777', 'B 的补偿'));
      }
      return base(url, init);
    });
    const router = renderAdmin(['ADMIN'], `/admin/credits?userId=${A}`);
    expect(await screen.findByText('A 的补偿')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '冲正' }));
    const dialog = await screen.findByRole('dialog', { name: '冲正流水' });
    expect(within(dialog).getByTestId('reverse-target')).toHaveTextContent(`用户 ID：${A}`);
    expect(within(dialog).getByTestId('reverse-target')).toHaveTextContent(
      '流水 ID：66666666-6666-4666-8666-666666666666',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: '取 消' }));

    await act(() => router.navigate(`/admin/credits?userId=${B}`));
    await waitFor(() => expect(screen.queryByText('A 的补偿')).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: '冲正' })).not.toBeInTheDocument();
    releaseB();
    expect(await screen.findByText('B 的补偿')).toBeInTheDocument();
  });

  it('I-05：详情重新获取返回 403 时显示无权限，不保留旧数据与操作，并重新确认会话', async () => {
    const RUN = '88888888-8888-4888-8888-888888888888';
    const calls = stubFetch((url) =>
      url.includes(`/admin/runs/${RUN}`)
        ? json({ code: 'FORBIDDEN', message: '没有权限执行此操作', requestId: 'r-403' }, 403)
        : url.includes('/users/me')
          ? json(user(['OPERATOR']))
          : undefined,
    );
    renderAdmin(['OPERATOR'], `/admin/runs?run=${RUN}`, (c) =>
      c.setQueryData(['admin', 'runs', 'detail', RUN], {
        id: RUN,
        jobId: RUN,
        jobTitle: '旧缓存任务',
        status: 'RUNNING',
        nodes: [],
        events: [],
      }),
    );
    expect(await screen.findByText('无权限')).toBeInTheDocument();
    expect(screen.queryByText('旧缓存任务')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '取消执行' })).not.toBeInTheDocument();
    await waitFor(() => expect(calls.some((c) => c.url.includes('/users/me'))).toBe(true));
  });

  it('A-02：双击只提交一次；失败重试复用业务键，重新打开换新键', async () => {
    let fail = true;
    const calls = stubFetch((url, init) => {
      if (init?.method !== 'POST') return undefined;
      if (url.includes('/credits/adjust') && fail)
        return json({ code: 'INTERNAL', message: '服务暂不可用', requestId: 'r-500' }, 500);
      return json({
        id: 'x',
        userId: 'u',
        deltaAvailable: 5,
        businessKey: 'k',
        createdAt: '',
        replayed: false,
      });
    });
    const U = '99999999-9999-4999-8999-999999999999';
    renderAdmin(['ADMIN'], `/admin/credits?userId=${U}`);
    const posts = () =>
      calls.filter((c) => c.init?.method === 'POST').map((c) => JSON.parse(c.init!.body as string));

    const openAdjust = async () => {
      fireEvent.click(await screen.findByRole('button', { name: '调整积分' }));
      const dialog = await screen.findByRole('dialog', { name: '调整积分' });
      fireEvent.change(within(dialog).getByRole('spinbutton', { name: '调整额' }), {
        target: { value: '5' },
      });
      fireEvent.change(within(dialog).getByRole('textbox', { name: '理由' }), {
        target: { value: '补偿服务异常' },
      });
      return dialog;
    };
    let dialog = await openAdjust();
    const ok = within(dialog).getByRole('button', { name: '调 整' });
    fireEvent.click(ok);
    fireEvent.click(ok);
    expect(await within(dialog).findByTestId('admin-action-error')).toHaveTextContent('r-500');
    expect(posts()).toHaveLength(1);
    fireEvent.click(ok);
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1].businessKey).toBe(posts()[0].businessKey);

    fireEvent.click(within(dialog).getByRole('button', { name: '取 消' }));
    fail = false;
    dialog = await openAdjust();
    expect(within(dialog).queryByTestId('admin-action-error')).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '调 整' }));
    await waitFor(() => expect(posts()).toHaveLength(3));
    expect(posts()[2].businessKey).not.toBe(posts()[0].businessKey);
  });

  // ───────────── 第二批 CR 第 2 轮回归 ─────────────

  const findDialog = async (title: string) =>
    (await screen.findByText(title)).closest<HTMLElement>('[role="dialog"]')!;

  it.each([
    [403, { code: 'FORBIDDEN', message: '没有权限执行此操作', requestId: 'r-403' }, '无权限'],
    [500, { code: 'INTERNAL', message: '服务暂不可用', requestId: 'r-500' }, '服务暂不可用'],
  ])(
    'R2-I02：审核弹窗打开后详情刷新返回 %i，弹窗关闭且不发出审核请求',
    async (status, body, shown) => {
      let broken = false;
      const calls = stubFetch((url) => {
        if (url.includes(`/admin/agents/${AGENT}`))
          return broken ? json(body, status) : json(agentDetail(1));
        if (url.includes('/users/me')) return json(user(['REVIEWER']));
        return undefined;
      });
      renderAdmin(['REVIEWER'], `/admin/agents?id=${AGENT}`);
      const approve = await screen.findByRole('button', { name: '通 过' });
      await waitFor(() => expect(approve).toBeEnabled());
      fireEvent.click(approve);
      const dialog = await findDialog('通过发布审核');
      fireEvent.change(within(dialog).getByRole('textbox', { name: '审核意见' }), {
        target: { value: '资料齐全同意发布' },
      });
      broken = true;
      await act(() => qc.invalidateQueries({ queryKey: ['admin', 'agents'] }));
      // 抽屉显示错误、操作入口消失；弹窗已关闭（测试环境下关闭动画不结束，节点仍在，点确认也不提交）
      expect(await screen.findByText(shown)).toBeInTheDocument();
      expect(screen.queryByTestId('admin-agent-detail')).not.toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: '通 过' }));
      await new Promise((r) => setTimeout(r, 50));
      expect(calls.some((c) => c.init?.method === 'POST')).toBe(false);
    },
  );

  it('R2-I02：详情刷新期间审核确认不可用，刷新完成后恢复', async () => {
    let release: (() => void) | null = null;
    let holdNext = false;
    stubFetch(() => undefined);
    const fetchMock = globalThis.fetch as unknown as Mock<
      (url: string, init?: RequestInit) => Promise<Response>
    >;
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes(`/admin/agents/${AGENT}`)) {
        if (holdNext) await new Promise<void>((r) => (release = r));
        return json(agentDetail(1));
      }
      return base(url, init);
    });
    renderAdmin(['ADMIN'], `/admin/agents?id=${AGENT}`);
    const approve = await screen.findByRole('button', { name: '通 过' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);
    const dialog = await findDialog('通过发布审核');
    const ok = () => within(dialog).getByRole('button', { name: '通 过' });
    expect(ok()).toBeEnabled();
    holdNext = true;
    const refetch = qc.invalidateQueries({ queryKey: ['admin', 'agents'] });
    await waitFor(() => expect(ok()).toBeDisabled());
    await waitFor(() => expect(release).not.toBeNull());
    await act(async () => {
      release!();
      await refetch;
    });
    await waitFor(() => expect(ok()).toBeEnabled());
  });

  it('R2-I02：执行取消弹窗打开后详情刷新失败，弹窗关闭且不发出取消请求', async () => {
    const RUN = '12121212-1212-4212-8212-121212121212';
    let broken = false;
    const calls = stubFetch((url) => {
      if (url.includes(`/admin/runs/${RUN}`))
        return broken
          ? json({ code: 'INTERNAL', message: '服务暂不可用', requestId: 'r' }, 500)
          : json({
              id: RUN,
              jobId: RUN,
              jobTitle: '进行中的任务',
              status: 'RUNNING',
              userId: RUN,
              agentNames: [],
              createdAt: new Date().toISOString(),
              finishedAt: null,
              jobStatus: 'RUNNING',
              hold: null,
              nodes: [],
              events: [],
            });
      return undefined;
    });
    renderAdmin(['ADMIN'], `/admin/runs?run=${RUN}`);
    const cancelBtn = await screen.findByRole('button', { name: '取消执行' });
    await waitFor(() => expect(cancelBtn).toBeEnabled());
    fireEvent.click(cancelBtn);
    const dialog = (await screen.findAllByText('取消执行'))
      .map((el) => el.closest<HTMLElement>('[role="dialog"]'))
      .find((d) => d?.querySelector('.ant-modal-title'))!;
    fireEvent.change(within(dialog).getByRole('textbox', { name: '理由' }), {
      target: { value: '用户要求停止执行' },
    });
    broken = true;
    await act(() => qc.invalidateQueries({ queryKey: ['admin', 'runs'] }));
    expect(await screen.findByText('服务暂不可用')).toBeInTheDocument();
    expect(screen.queryByText('进行中的任务')).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '取消执行' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.some((c) => c.init?.method === 'POST')).toBe(false);
  });

  // 核对跟踪（R2-I01 / R3-I01 / R3-I02）的公共装置：track 决定按调用 ID 查询的应答
  const INV = 'abababab-abab-4bab-8bab-abababababab';
  const REC = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd';
  const rec = (status: string) => ({
    id: REC,
    resolution: 'succeeded',
    status,
    evidence: '服务方确认已完成',
    rejectReason: null,
    actorId: 'u-ADMIN',
    createdAt: new Date().toISOString(),
    appliedAt: status === 'APPLIED' ? new Date().toISOString() : null,
  });
  const inv = (r: unknown) => ({
    id: INV,
    runId: INV,
    jobId: INV,
    status: 'UNKNOWN',
    agentId: AGENT,
    agentName: '断连服务',
    version: '1',
    externalTaskId: 'ext-1',
    attemptCount: 1,
    errorCode: null,
    errorMessage: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
    attempts: [],
    reconciliation: r,
  });
  const page = (status: string) => json({ items: [inv(rec(status))], nextCursor: null });
  function reconcileHarness(track: () => Response, post?: () => Promise<Response>) {
    const calls = stubFetch((url, init) => {
      if (init?.method === 'POST' && url.includes(`/admin/invocations/${INV}/reconcile`))
        return json(rec('PENDING'));
      if (url.includes(`/admin/invocations?id=${INV}`)) return track();
      if (url.includes('/admin/invocations')) return json({ items: [inv(null)], nextCursor: null });
      return undefined;
    });
    if (post) {
      const fetchMock = globalThis.fetch as unknown as Mock<
        (url: string, init?: RequestInit) => Promise<Response>
      >;
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
        init?.method === 'POST' ? (calls.push({ url, init }), post()) : base(url, init),
      );
    }
    let spy: { mock: { calls: unknown[][] } } | undefined;
    const router = renderAdmin(['ADMIN'], '/admin/unknown', (c) => {
      spy = vi.spyOn(c, 'invalidateQueries');
    });
    const invalidations = (k: string) =>
      spy!.mock.calls.filter(
        (a) => JSON.stringify((a[0] as { queryKey?: unknown })?.queryKey) === `["${k}"]`,
      ).length;
    const tracks = () => calls.filter((c) => c.url.includes(`/admin/invocations?id=${INV}`)).length;
    const submit = async () => {
      fireEvent.click(await screen.findByRole('button', { name: '核对' }));
      const dialog = await findDialog('核对未知结果');
      fireEvent.click(within(dialog).getByLabelText('服务方已执行成功'));
      fireEvent.change(within(dialog).getByRole('textbox', { name: '证据' }), {
        target: { value: '服务方确认已完成' },
      });
      fireEvent.change(within(dialog).getByRole('textbox', { name: '理由' }), {
        target: { value: '服务方确认已执行成功' },
      });
      fireEvent.click(within(dialog).getByRole('button', { name: '提交核对' }));
    };
    return { router, invalidations, tracks, submit };
  }

  it('R2-I01：判定成功的核对异步生效后，再次刷新个人积分与任务缓存（离开未知结果列表也继续跟踪）', async () => {
    let applied = false;
    const h = reconcileHarness(() => page(applied ? 'APPLIED' : 'PENDING'));
    await h.submit();
    await waitFor(() => expect(h.invalidations('credits')).toBe(1));
    expect(h.invalidations('jobs')).toBe(1);
    // 核对还在进行：跟踪查询按调用 ID 发出；切到别的分区不影响跟踪
    await waitFor(() => expect(h.tracks()).toBeGreaterThan(0));
    await act(() => h.router.navigate('/admin/audit'));
    expect(h.invalidations('credits')).toBe(1);
    applied = true;
    await waitFor(() => expect(h.invalidations('credits')).toBe(2), { timeout: 6_000 });
    expect(h.invalidations('jobs')).toBe(2);
    // 结束跟踪：不再查询
    const n = h.tracks();
    await new Promise((r) => setTimeout(r, 3_500));
    expect(h.tracks()).toBe(n);
  }, 20_000);

  it.each([
    [
      '被新的核对取代',
      () => json({ items: [inv({ ...rec('PENDING'), id: 'other' })], nextCursor: null }),
    ],
    ['调用不存在', () => json({ items: [], nextCursor: null })],
  ])(
    'R2-I01：%s时结束跟踪并刷新',
    async (_name, track) => {
      const h = reconcileHarness(track);
      await h.submit();
      await waitFor(() => expect(h.invalidations('credits')).toBe(2), { timeout: 4_000 });
      expect(h.invalidations('jobs')).toBe(2);
      const n = h.tracks();
      expect(n).toBe(1);
      await new Promise((r) => setTimeout(r, 3_500));
      expect(h.tracks()).toBe(n);
    },
    15_000,
  );

  it('R3-I01：跟踪查询返回 403 时立即停止跟踪（不再轮询），并保守刷新个人积分与任务', async () => {
    const h = reconcileHarness(() =>
      json({ code: 'FORBIDDEN', message: '没有权限执行此操作', requestId: 'r-403' }, 403),
    );
    await h.submit();
    await waitFor(() => expect(h.invalidations('credits')).toBe(2), { timeout: 4_000 });
    expect(h.invalidations('jobs')).toBe(2);
    expect(h.tracks()).toBe(1);
    await new Promise((r) => setTimeout(r, 3_500));
    expect(h.tracks()).toBe(1);
  }, 15_000);

  it('R3-I01：跟踪查询偶发 500 时按退避重试，恢复后照常结束', async () => {
    const answers = [
      () => json({ code: 'INTERNAL', message: '服务暂不可用', requestId: 'r' }, 500),
      () => page('APPLIED'),
    ];
    const at: number[] = [];
    const h = reconcileHarness(() => {
      at.push(Date.now());
      return answers[Math.min(at.length - 1, answers.length - 1)]!();
    });
    await h.submit();
    await waitFor(() => expect(h.invalidations('credits')).toBe(2), { timeout: 9_000 });
    expect(h.tracks()).toBe(2);
    // 第一次失败后的间隔为基础间隔的 2 倍（6 秒）
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(5_500);
  }, 20_000);

  it('R3-I02：提交未返回时换了账号，返回后不为新账号写入跟踪', async () => {
    let release: (() => void) | null = null;
    const h = reconcileHarness(
      () => page('PENDING'),
      () =>
        new Promise<Response>((r) => {
          release = () => r(json(rec('PENDING')));
        }),
    );
    await h.submit();
    await waitFor(() => expect(release).not.toBeNull());
    // 另一个账号登录（会话缓存换成新用户）
    act(() => qc.setQueryData(SESSION_KEY, user(['ADMIN', 'OPERATOR'])));
    await act(async () => {
      release!();
      await new Promise((r) => setTimeout(r, 50));
    });
    await new Promise((r) => setTimeout(r, 500));
    expect(h.tracks()).toBe(0);
    expect(qc.getQueryData(['admin', 'reconcile-watch', 'u-ADMIN']) ?? []).toEqual([]);
    expect(qc.getQueryData(['admin', 'reconcile-watch', 'u-ADMIN-OPERATOR']) ?? []).toEqual([]);
  });

  it('R2-A01：输入非法 ID 后网址切到合法 ID，错误提示随之清除', async () => {
    const U = '13131313-1313-4313-8313-131313131313';
    stubFetch(() => undefined);
    const router = renderAdmin(['ADMIN'], '/admin/credits');
    const box = await screen.findByPlaceholderText('用户 ID');
    fireEvent.change(box, { target: { value: 'not-an-id' } });
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter', keyCode: 13 });
    expect(await screen.findByText('请填写正确的 ID')).toBeInTheDocument();
    await act(() => router.navigate(`/admin/credits?userId=${U}`));
    await waitFor(() => expect(screen.queryByText('请填写正确的 ID')).not.toBeInTheDocument());
    expect(screen.getByPlaceholderText('用户 ID')).toHaveValue(U);
    expect(screen.getByPlaceholderText('用户 ID')).not.toHaveAttribute('aria-invalid', 'true');
  });
});
