import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { CSRF_COOKIE, CSRF_HEADER } from '@agent-studio/contracts';
import { createPrismaClient, rewards } from '@agent-studio/database';
import { rootEnv } from '../../../vitest.env.mjs';
import { becomeDeveloper } from './helpers';

async function createAgent(page: Page, name: string): Promise<string> {
  const csrf = (await page.context().cookies()).find((c) => c.name === CSRF_COOKIE)!.value;
  const res = await page.request.post('/api/v1/developer/agents', {
    headers: { [CSRF_HEADER]: csrf },
    data: { draft: { name, description: '贡献奖励', category: 'writing' } },
  });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

/** 直接写测试库：生成报价 120 的版本 1，发放两笔奖励并冲正其中一笔。 */
async function grantAndReverse(agentId: string) {
  const prisma = createPrismaClient(rootEnv().DATABASE_URL_TEST!);
  try {
    const version = await prisma.agentVersion.create({
      data: {
        agentId,
        version: 1,
        snapshot: {},
        protocolVersion: 'marketplace-http-v1',
        executionMode: 'sync',
        visibility: 'PUBLIC',
        priceMode: 'fixed',
        priceCredits: 120,
        limits: {},
        dataPolicy: 'task-input-only',
      },
    });
    // 16 TASK-001.02：奖励流水的任务、报价项有外键，先建真实的报价、报价项与任务
    const agent = await prisma.agent.findUniqueOrThrow({ where: { id: agentId } });
    const quote = await prisma.quote.create({
      data: {
        ownerId: agent.developerId,
        title: 't',
        description: 'd',
        mode: 'AGENT',
        input: {},
        attachmentIds: [],
        inputDigest: 'x',
        budgetCredits: 240,
        serviceCredits: 240,
        platformFee: 0,
        total: 240,
        feeRuleVersion: 1,
        dataRecipients: [],
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const [q1, q2] = [randomUUID(), randomUUID()];
    await prisma.quoteItem.createMany({
      data: [q1, q2].map((id, i) => ({
        id,
        quoteId: quote.id,
        subtaskKey: `s${i}`,
        capabilityId: 'text.copywrite',
        agentId,
        agentVersionId: version.id,
        priceVersionId: version.priceVersionId!,
        serviceCredits: 120,
      })),
    });
    const job = await prisma.job.create({
      data: {
        ownerId: agent.developerId,
        title: 't',
        description: 'd',
        mode: 'AGENT',
        input: {},
        budgetCredits: 240,
        quoteId: quote.id,
      },
    });
    await rewards.grantRewards(prisma, [
      { quoteItemId: q1, agentVersionId: version.id, serviceCredits: 120, jobId: job.id },
      { quoteItemId: q2, agentVersionId: version.id, serviceCredits: 120, jobId: job.id },
    ]);
    await rewards.reverseReward(prisma, {
      quoteItemId: q2,
      reasonCode: 'DISPUTE_OVERTURNED',
      note: '内部说明：不应展示给开发者',
    });
  } finally {
    await prisma.$disconnect();
  }
}

test('贡献奖励：从开发者中心进入，显示余额、累计发放与流水（含冲正）；其他开发者看不到', async ({
  page,
  browser,
}) => {
  await becomeDeveloper(page, 'rewards');
  const name = `奖励服务 ${Date.now()}`;
  await grantAndReverse(await createAgent(page, name));

  await page.goto('/developer');
  await expect(page.getByTestId('dev-link-贡献奖励')).not.toContainText('即将上线');
  await page.getByTestId('dev-link-贡献奖励').click();
  await expect(page).toHaveURL(/\/developer\/rewards$/);
  await expect(page.getByTestId('rewards-balance')).toContainText('120');
  await expect(page.getByTestId('rewards-granted')).toContainText('240');
  const rows = page.getByTestId('rewards-ledger').locator('tbody tr.ant-table-row');
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText('冲正');
  await expect(rows.first()).toContainText('−120'); // formatDelta 使用减号 U+2212
  await expect(rows.first()).toContainText('争议改判');
  await expect(page.getByText('内部说明')).toHaveCount(0);
  await expect(rows.nth(1)).toContainText('验收发放');
  await expect(rows.nth(1)).toContainText(`${name} · v1`);

  const other = await browser.newPage();
  try {
    await becomeDeveloper(other, 'rewards-other');
    await other.goto('/developer/rewards');
    await expect(other.getByTestId('rewards-balance')).toContainText('0');
    await expect(other.getByText('暂无奖励记录')).toBeVisible();
  } finally {
    await other.close();
  }
});
