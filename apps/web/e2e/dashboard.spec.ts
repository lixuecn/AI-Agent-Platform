import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import dayjs from 'dayjs';
import { createPrismaClient } from '@agent-studio/database';
import { rootEnv } from '../../../vitest.env.mjs';
import { registerViaApi } from './helpers';
import { createJobViaApi, publishStubAgent, startStubAgent, type StubAgent } from './stub-agent';

let stub: StubAgent;
test.beforeAll(async () => {
  stub = await startStubAgent();
});
test.afterAll(() => stub.close());

async function waitStatus(page: Page, jobId: string, status: string) {
  await expect
    .poll(async () => (await (await page.request.get(`/api/v1/jobs/${jobId}`)).json()).status, {
      timeout: 30_000,
    })
    .toBe(status);
}

test('17 REQ-004：点击“失败”卡片，列表条数与卡片一致；切换日期范围后数字刷新', async ({ page }) => {
  test.setTimeout(120_000);
  const tag = randomUUID().slice(0, 8);
  const agentId = await publishStubAgent(stub, tag);
  await registerViaApi(page, 'dash');

  // 两个失败任务（服务方返回不可重试的失败），一个待验收
  stub.set({ text: '', artifacts: [], fail: { code: 'BAD_INPUT', message: '无法处理' } });
  const f1 = await createJobViaApi(page, agentId);
  await waitStatus(page, f1.jobId, 'FAILED');
  const f2 = await createJobViaApi(page, agentId);
  await waitStatus(page, f2.jobId, 'FAILED');
  stub.set({ text: '完成', artifacts: [] });
  const ok = await createJobViaApi(page, agentId);
  await waitStatus(page, ok.jobId, 'REVIEWING');

  // 其中一个失败任务归到 10 天前创建
  const prisma = createPrismaClient(rootEnv().DATABASE_URL_TEST!);
  try {
    await prisma.job.update({
      where: { id: f1.jobId },
      data: { createdAt: dayjs().subtract(10, 'day').toDate() },
    });
  } finally {
    await prisma.$disconnect();
  }

  await page.goto('/dashboard');
  const failedCard = page.getByTestId('card-job-FAILED');
  await expect(failedCard).toContainText('2');
  await expect(page.getByTestId('card-job-REVIEWING')).toContainText('1');
  await expect(page.getByTestId('card-pending-review')).toContainText('1');
  await expect(page.getByTestId('recent-artifacts')).toContainText('暂无数据');

  // 卡片 → 任务列表（同样的状态与日期范围）
  await failedCard.click();
  await expect(page).toHaveURL(/\/jobs\?status=FAILED&from=\d{4}-\d{2}-\d{2}&to=\d{4}-\d{2}-\d{2}/);
  await expect(page.getByTestId('jobs-total')).toHaveText('共 2 个');
  await expect(page.locator('.ant-table-tbody tr.ant-table-row')).toHaveCount(2);

  // 切换为近 3 天：10 天前的失败任务不再计入
  await page.goto('/dashboard');
  await expect(failedCard).toContainText('2');
  const inputs = page.locator('.ant-picker-range input');
  await inputs.nth(0).click();
  await inputs.nth(0).fill(dayjs().subtract(2, 'day').format('YYYY-MM-DD'));
  await inputs.nth(0).press('Enter');
  await inputs.nth(1).fill(dayjs().format('YYYY-MM-DD'));
  await inputs.nth(1).press('Enter');
  await expect(page).toHaveURL(
    new RegExp(`from=${dayjs().subtract(2, 'day').format('YYYY-MM-DD')}`),
  );
  await expect(failedCard).toContainText('1');
  await failedCard.click();
  await expect(page.getByTestId('jobs-total')).toHaveText('共 1 个');
  await expect(page.locator('.ant-table-tbody tr.ant-table-row')).toHaveCount(1);
});
