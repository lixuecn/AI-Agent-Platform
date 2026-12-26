import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { registerViaApi } from './helpers';
import { createJobViaApi, publishStubAgent, startStubAgent, type StubAgent } from './stub-agent';

/** 本用例独占的能力：测试库里其他用例发布的服务不会成为切换候选 */
const CAPABILITY = 'text.review';
const TASK_PATH = '/agents/x/tasks';

let original: StubAgent;
let replacement: StubAgent;
test.beforeAll(async () => {
  original = await startStubAgent();
  replacement = await startStubAgent();
});
test.afterAll(async () => {
  await original.close();
  await replacement.close();
});

test('21 REQ-003：原服务确定失败 → 页面显示切换确认（指定服务的任务）→ 用户确认 → 新服务执行，任务待验收', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const tag = randomUUID().slice(0, 8);
  // 原服务拒绝平台凭据（401：确定未执行，可切换）；新服务正常交付
  original.set({ httpStatus: 401, text: '', artifacts: [] });
  replacement.set({ text: '新服务交付的审校结果', artifacts: [] });
  const fromId = await publishStubAgent(original, `fo-a-${tag}`, [CAPABILITY], 20);
  await publishStubAgent(replacement, `fo-b-${tag}`, [CAPABILITY], 30);

  await registerViaApi(page, 'failover');
  const { jobId } = await createJobViaApi(page, fromId);
  await page.goto(`/jobs/${jobId}`);

  const card = page.getByTestId('switch-request');
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toContainText('任务指定了服务');
  await expect(card).toContainText(`产物服务 fo-b-${tag}`);
  await expect(card).toContainText('贵 10 积分');
  await expect(page.getByTestId('switch-extra-hold')).toHaveText('不需要');
  // 确认前不调用新服务
  expect(original.hits.get(TASK_PATH)).toBe(1);
  expect(replacement.hits.get(TASK_PATH) ?? 0).toBe(0);

  await page.getByTestId('switch-confirm').click();
  await page.getByRole('button', { name: '确认更换', exact: true }).last().click();
  await expect(page.getByTestId('job-status')).toHaveText('待验收', { timeout: 30_000 });
  await expect(page.getByTestId('node-output')).toContainText('新服务交付的审校结果');
  await expect(page.getByTestId('node-replaced')).toContainText(`产物服务 fo-a-${tag}`);
  await expect(page.getByTestId('switch-request')).toHaveCount(0);
  await expect(page.getByText('更换服务记录')).toBeVisible();
  expect(replacement.hits.get(TASK_PATH)).toBe(1);
});
