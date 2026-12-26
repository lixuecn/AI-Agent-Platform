import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createPrismaClient, workflows } from '@agent-studio/database';
import { rootEnv } from '../../../vitest.env.mjs';
import { registerViaApi } from './helpers';
import { publishStubAgent, startStubAgent, type StubAgent } from './stub-agent';

let stub: StubAgent;
test.beforeAll(async () => {
  stub = await startStubAgent();
  const prisma = createPrismaClient(rootEnv().DATABASE_URL_TEST!);
  try {
    await workflows.seedWorkflowTemplates(prisma);
  } finally {
    await prisma.$disconnect();
  }
});
test.afterAll(() => stub.close());

test('15 REQ-005：从模板发布任务，运行图节点依次执行中 → 成功，刷新后由快照恢复，点击节点查看结果', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const tag = randomUUID().slice(0, 8);
  // 每个节点执行 4 秒：页面能观察到“执行中”
  stub.set({ delayMs: 4_000, text: `秋季新品文案 ${tag}`, artifacts: [] });
  // 同一个桩服务同时提供文案与图片能力：两个节点都会匹配到它
  await publishStubAgent(stub, tag, ['text.copywrite', 'image.generate']);
  await registerViaApi(page, 'wf');

  // 工作流中心：模板卡片 → 只读预览 → 使用此模板发布任务
  await page.goto('/workflows');
  await expect(page).toHaveTitle('工作流 - Agent Studio');
  await page.getByTestId('workflow-card-copy-image').click();
  await expect(page.getByTestId('workflow-graph')).toBeVisible();
  await expect(page.getByTestId('wf-node-copy')).toBeVisible();
  await expect(page.getByTestId('wf-node-image')).toBeVisible();
  await page.getByRole('button', { name: '使用此模板发布任务' }).click();
  await expect(page).toHaveURL(/\/jobs\/new\?workflowId=/);
  await expect(page.getByTestId('template-name')).toContainText('文案 → 图片');

  await page.getByLabel('标题').fill(`模板任务 ${tag}`);
  await page.getByLabel('需求描述').fill('先写文案再配图');
  await page.getByLabel('输入（JSON）').fill('{"prompt":"秋季新品"}');
  await page.getByRole('button', { name: '获取报价' }).click();
  await expect(page.getByText('报价确认')).toBeVisible();
  // 两个节点各一项（各 20 积分），按节点列出数据接收方
  await expect(page.getByText('营销文案').first()).toBeVisible();
  await expect(page.getByText('配图生成').first()).toBeVisible();
  await expect(page.getByText('上游节点输出：营销文案（文本）')).toBeVisible();
  await page.getByRole('checkbox', { name: /我已确认/ }).check();
  await page.getByRole('button', { name: /确认\s*提交/ }).click();
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);

  // 运行图：文案执行中、图片等待 → 文案成功、图片执行中 → 全部成功
  const copy = page.getByTestId('wf-node-copy');
  const image = page.getByTestId('wf-node-image');
  await expect(copy).toHaveAttribute('data-status', 'RUNNING', { timeout: 20_000 });
  await expect(image).toHaveAttribute('data-status', 'PENDING');
  await expect(copy).toHaveAttribute('data-status', 'SUCCEEDED', { timeout: 20_000 });
  await expect(image).toHaveAttribute('data-status', 'RUNNING', { timeout: 20_000 });
  await expect(image).toHaveAttribute('data-status', 'SUCCEEDED', { timeout: 20_000 });
  await expect(page.getByTestId('job-status')).toHaveText('待验收', { timeout: 20_000 });
  await expect(page.getByTestId('run-progress')).toHaveText('已完成节点 2 / 2');

  // 刷新：状态由快照恢复；默认展示最终输出节点，点击上游节点查看其结果
  await page.reload();
  await expect(copy).toHaveAttribute('data-status', 'SUCCEEDED');
  await expect(image).toHaveAttribute('data-status', 'SUCCEEDED');
  await expect(page.getByTestId('node-card-image')).toBeVisible();
  await copy.click();
  const card = page.getByTestId('node-card-copy');
  await expect(card).toBeVisible();
  await expect(card.getByTestId('node-output')).toContainText(`秋季新品文案 ${tag}`);
});
