import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { createPrismaClient } from '@agent-studio/database';
import { rootEnv } from '../../../vitest.env.mjs';
import { registerViaApi } from './helpers';
import { publishCopywriter } from './provider-agents';

/** 发布文案任务并等待执行到“待验收”（服务费 30 + 平台费 3 = 33，冻结预算 200） */
async function submitJob(page: Page, agentId: string, title: string): Promise<string> {
  await page.goto(`/jobs/new?agentId=${agentId}`);
  await page.getByLabel('标题').fill(title);
  await page.getByLabel('需求描述').fill('为新品咖啡写一段种草文案');
  await page.getByLabel('文案主题').fill('秋季限定拿铁');
  await page.getByRole('button', { name: '获取报价' }).click();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: /确认\s*提交/ }).click();
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId('job-status')).toHaveText('待验收', { timeout: 30_000 });
  return page.url().split('/').pop()!;
}

test('16 REQ-007：任务完成 → 验收通过（确认结算与释放金额）→ 积分流水出现结算与释放、开发者奖励发放 → 评 5 星', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const tag = randomUUID().slice(0, 8);
  const agentId = await publishCopywriter(tag);
  await registerViaApi(page, 'accept');
  const jobId = await submitJob(page, agentId, `验收文案 ${tag}`);

  const panel = page.getByTestId('acceptance-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByText('已交付')).toBeVisible();
  await panel.getByTestId('accept').click();
  await expect(page.getByTestId('confirm-settle')).toHaveText('33');
  await expect(page.getByTestId('confirm-release')).toHaveText('167');
  await page.getByRole('button', { name: '确认通过' }).click();
  await expect(page.getByTestId('job-status')).toHaveText('已完成');

  // 积分：可用 1000 − 33，冻结 0；流水出现结算与释放
  const account = await (await page.request.get('/api/v1/credits/account')).json();
  expect(account).toMatchObject({ available: 967, held: 0 });
  await page.goto('/account/credits');
  await expect(page.getByText('任务消耗').first()).toBeVisible();
  await expect(page.getByText('冻结释放').first()).toBeVisible();

  // 开发者奖励发放
  const prisma = createPrismaClient(rootEnv().DATABASE_URL_TEST!);
  try {
    const rewards = await prisma.developerRewardLedger.findMany({ where: { jobId } });
    expect(rewards.map((r) => [r.type, r.rewardPoints])).toEqual([['GRANT', 30]]);
  } finally {
    await prisma.$disconnect();
  }

  // 评价 5 星
  await page.goto(`/jobs/${jobId}`);
  const rating = page.getByTestId(`rating-${agentId}`);
  await expect(rating).toBeVisible();
  await rating.getByRole('radio').nth(4).click();
  await rating.getByPlaceholder('说说使用体验（可选）').fill('文案很有感染力');
  await rating.getByRole('button', { name: '提交评价' }).click();
  await expect(rating.getByText('文案很有感染力')).toBeVisible();
  await expect(rating.getByRole('button', { name: '修改' })).toBeVisible();

  // 服务详情出现评价（纯文本、昵称脱敏）
  await page.goto(`/agents/${agentId}`);
  await expect(page.getByTestId('agent-reviews').getByText('文案很有感染力')).toBeVisible();
});

test('16 REQ-007：另一任务拒绝（填写原因）→ 重做 → 新 Run 执行到待验收', async ({ page }) => {
  test.setTimeout(120_000);
  const tag = randomUUID().slice(0, 8);
  const agentId = await publishCopywriter(tag);
  await registerViaApi(page, 'redo');
  const jobId = await submitJob(page, agentId, `重做文案 ${tag}`);

  const panel = page.getByTestId('acceptance-panel');
  await panel.getByTestId('reject').click();
  const dialog = page.getByRole('dialog', { name: '拒绝成果' });
  await dialog.getByLabel('拒绝原因').fill('太短');
  await dialog.getByRole('button', { name: /^提\s*交$/ }).click();
  await expect(dialog.getByText(/拒绝原因需/)).toBeVisible();
  await dialog.getByLabel('拒绝原因').fill('文案缺少产地与口味描述，请补充');
  await dialog.getByRole('button', { name: /^提\s*交$/ }).click();
  await expect(page.getByTestId('review-case')).toContainText('已拒绝，可重做');
  await expect(page.getByTestId('job-status')).toHaveText('待验收');

  await panel.getByTestId('redo').click();
  // antd 两字按钮文本中间会插入空格
  await page
    .locator('.ant-popconfirm')
    .getByRole('button', { name: /^重\s*做$/ })
    .click();
  // 新的执行：执行历史出现 2 次，最终再次待验收
  await expect(page.getByText('执行历史')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('job-status')).toHaveText('待验收', { timeout: 30_000 });
  const prisma = createPrismaClient(rootEnv().DATABASE_URL_TEST!);
  try {
    const runs = await prisma.run.findMany({ where: { jobId }, orderBy: { runNo: 'asc' } });
    expect(runs.map((r) => [r.runNo, r.status])).toEqual([
      [1, 'SUCCEEDED'],
      [2, 'SUCCEEDED'],
    ]);
    const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.currentRunId).toBe(runs[1]!.id);
  } finally {
    await prisma.$disconnect();
  }
  // 冻结：原冻结释放，按原报价新冻结 33
  const account = await (await page.request.get('/api/v1/credits/account')).json();
  expect(account).toMatchObject({ available: 967, held: 33 });
});
