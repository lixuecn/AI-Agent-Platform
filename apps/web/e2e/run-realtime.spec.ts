import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { RUN_STATUS_LABELS, type RunStatus } from '@agent-studio/contracts';
import { registerViaApi } from './helpers';
import { createJobViaApi, publishStubAgent, startStubAgent, type StubAgent } from './stub-agent';

let stub: StubAgent;
test.beforeAll(async () => {
  stub = await startStubAgent();
});
test.afterAll(() => stub.close());

test('14 REQ-004：实时连接被拒时显示“连接中断，正在重连”，恢复后补齐；最终状态与数据库一致、事件不重复；输出安全渲染', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const tag = randomUUID().slice(0, 8);
  // 执行时间要长于断网阶段：轮询若先看到终态，页面按设计不再订阅（无需重连）
  stub.set({
    delayMs: 15_000,
    text: [
      '## 文案结果',
      '<script>window.__outputXss = 1</script>',
      `![追踪图](${stub.base}/tracker.png)`,
      '[品牌官网](https://example.com)',
    ].join('\n\n'),
    artifacts: [],
  });
  const agentId = await publishStubAgent(stub, tag);
  await registerViaApi(page, 'rt');
  const { jobId, runId } = await createJobViaApi(page, agentId);

  // 事件流先被拦截（模拟断网），页面退回轮询并提示重连
  const block = (route: { abort: () => Promise<void> }) => route.abort();
  await page.route('**/api/v1/runs/*/events*', block);
  await page.goto(`/jobs/${jobId}`);
  await expect(page.getByTestId('stream-reconnecting')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('连接中断，正在重连')).toBeVisible();

  // 恢复连接：重新订阅（after=已收到序号）后补齐，最终状态与数据库一致
  const resumed = page.waitForRequest(/\/api\/v1\/runs\/[^/]+\/events\?after=\d+/, {
    timeout: 30_000,
  });
  await page.unroute('**/api/v1/runs/*/events*', block);
  await resumed;
  await expect(page.getByTestId('job-status')).toHaveText('待验收', { timeout: 30_000 });
  await expect(page.getByTestId('stream-reconnecting')).toBeHidden();
  const run = (await (await page.request.get(`/api/v1/runs/${runId}`)).json()) as {
    status: RunStatus;
    lastSeq: number;
    events: { seq: number }[];
  };
  expect(run.status).toBe('SUCCEEDED');
  await expect(page.getByTestId('run-status')).toHaveText(RUN_STATUS_LABELS[run.status]);
  await expect(page.getByTestId('run-progress')).toHaveText('已完成节点 1 / 1');
  // 日志按 seq 去重：每个事件恰好一条
  const log = page.getByTestId('event-log');
  await expect(log.locator('[data-seq]')).toHaveCount(run.events.length);
  await expect(log.getByText('执行完成，等待验收')).toHaveCount(1);

  // 外部文本安全渲染：脚本不执行、外部图片不自动请求、链接带 noopener
  const out = page.getByTestId('node-output');
  await expect(out.getByRole('heading', { name: '文案结果' })).toBeVisible();
  expect(
    await page.evaluate(() => (window as unknown as { __outputXss?: number }).__outputXss),
  ).toBeUndefined();
  await expect(out.locator('img')).toHaveCount(0);
  await expect(out.getByTestId('md-image-link')).toHaveAttribute(
    'href',
    `${stub.base}/tracker.png`,
  );
  expect(stub.hits.get('/tracker.png') ?? 0).toBe(0);
  await expect(out.getByRole('link', { name: '品牌官网' })).toHaveAttribute(
    'rel',
    /noopener noreferrer/,
  );
});

test('14 REQ-004.01/02：实时推送状态与进度（不显示伪造百分比），执行详情页 /runs/:id 一致', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const tag = randomUUID().slice(0, 8);
  stub.set({ delayMs: 3000, text: '实时结果', artifacts: [] });
  const agentId = await publishStubAgent(stub, tag);
  await registerViaApi(page, 'rt2');
  const { jobId, runId } = await createJobViaApi(page, agentId);
  let sseRequests = 0;
  page.on('request', (r) => {
    if (/\/api\/v1\/runs\/[^/]+\/events\?/.test(r.url())) sseRequests += 1;
  });
  const sse = page.waitForRequest(/\/api\/v1\/runs\/[^/]+\/events\?after=\d+/);
  await page.goto(`/jobs/${jobId}`);
  await sse;
  await expect(page.getByTestId('run-progress')).toHaveText('已完成节点 0 / 1');
  await expect(page.locator('.ant-progress')).toHaveCount(0);
  await expect(page.getByTestId('job-status')).toHaveText('待验收', { timeout: 30_000 });
  await expect(page.getByTestId('run-progress')).toHaveText('已完成节点 1 / 1');
  // 终态送达后关闭连接，不再重连（浏览器 EventSource 默认约 3 秒自动重连，等待超过该间隔）
  await expect(page.getByTestId('stream-reconnecting')).toBeHidden();
  const afterTerminal = sseRequests;
  await page.waitForTimeout(5000);
  expect(sseRequests).toBe(afterTerminal);

  await page.goto(`/runs/${runId}`);
  await expect(page.getByRole('heading', { name: '第 1 次执行' })).toBeVisible();
  await expect(page.getByTestId('run-status')).toHaveText('已完成');
  await expect(page.getByTestId('node-output')).toContainText('实时结果');
});

test('14 REQ-002.03：收到 snapshot.required 时页面重新获取快照，再按新的序号订阅', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const tag = randomUUID().slice(0, 8);
  stub.set({ delayMs: 6000, text: '补快照结果', artifacts: [] });
  const agentId = await publishStubAgent(stub, tag);
  await registerViaApi(page, 'rt3');
  const { jobId, runId } = await createJobViaApi(page, agentId);

  // 第一次订阅返回 snapshot.required（模拟序号早于保留窗口）
  let served = false;
  await page.route('**/api/v1/runs/*/events*', async (route) => {
    if (served) return route.continue();
    served = true;
    await route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
      body: 'event: snapshot.required\ndata: {}\n\n',
    });
  });
  const snapshots: string[] = [];
  let subscribes = 0;
  page.on('request', (r) => {
    if (/\/api\/v1\/runs\/[^/]+\/events\?after=\d+/.test(r.url())) subscribes += 1;
    if (r.method() === 'GET' && new URL(r.url()).pathname === `/api/v1/runs/${runId}`)
      snapshots.push(r.url());
  });
  await page.goto(`/jobs/${jobId}`);
  await expect.poll(() => served).toBe(true);
  // 重新取快照后再次订阅（真实事件流）
  await expect.poll(() => snapshots.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
  await expect.poll(() => subscribes, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
  await expect(page.getByTestId('job-status')).toHaveText('待验收', { timeout: 30_000 });
  await expect(page.getByTestId('run-status')).toHaveText('已完成');
});
