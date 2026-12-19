import { expect, test } from '@playwright/test';
import { createPrismaClient, credits } from '@agent-studio/database';
import { rootEnv } from '../../../vitest.env.mjs';
import { PASSWORD, registerViaApi, uniqueEmail } from './helpers';

test('新用户注册后看到赠送积分与 1 条流水，个人中心显示可用积分', async ({ page }) => {
  await page.goto('/register');
  await page.getByLabel('邮箱').fill(uniqueEmail('credits'));
  await page.getByLabel('密码').fill(PASSWORD);
  await page.getByRole('main').getByRole('button', { name: '注册', exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);

  // 页头可用积分
  await expect(page.getByTestId('header-credits')).toHaveText('1,000');
  await page.getByTestId('header-credits').click();
  await expect(page).toHaveURL(/\/account\/credits$/);
  await expect(page).toHaveTitle('积分账户 - Agent Studio');

  const main = page.getByRole('main');
  await expect(main.getByTestId('credits-available')).toContainText('1,000');
  await expect(main.getByTestId('credits-held')).toContainText('0');
  await expect(main.getByTestId('credits-consumed')).toContainText('0');

  const rows = main.locator('.ant-table-tbody tr.ant-table-row');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('注册赠送');
  await expect(rows.first()).toContainText('+1,000');

  // 按类型筛选为空时显示空状态
  await main.getByLabel('流水类型').click();
  await page.locator('.ant-select-item-option', { hasText: '任务冻结' }).click();
  await expect(main.getByText('暂无流水')).toBeVisible();

  // 用量统计为空
  await main.getByRole('tab', { name: '用量统计' }).click();
  await expect(main.getByText('暂无用量记录')).toBeVisible();

  await page.goto('/account/profile');
  await expect(page.getByTestId('profile-credits')).toContainText('1,000');
});

test('流水分页、冻结金额与用量按模型统计', async ({ page }) => {
  await registerViaApi(page, 'ledger');
  const me = await (await page.request.get('/api/v1/users/me')).json();

  const env = rootEnv();
  const prisma = createPrismaClient(env.DATABASE_URL_TEST!);
  try {
    // 25 次冻结 → 26 条流水（含注册赠送）
    for (let i = 0; i < 25; i++) await credits.hold(prisma, me.id, 2, {}, `e2e:${me.id}:${i}`);
    const h = await credits.hold(prisma, me.id, 100, {}, `e2e:${me.id}:settle`);
    await prisma.usageRecord.create({
      data: {
        userId: me.id,
        holdId: h.hold.id,
        kind: 'LLM',
        provider: 'mock',
        model: 'mock-model',
        inputTokens: 12000,
        outputTokens: 3000,
        priceVersion: 1,
        credits: 18,
        idempotencyKey: `e2e:${me.id}:u1`,
      },
    });
    await credits.settle(prisma, h.hold.id, 18);
  } finally {
    await prisma.$disconnect();
  }

  await page.goto('/account/credits');
  const main = page.getByRole('main');
  await expect(main.getByTestId('credits-available')).toContainText('932'); // 1000 − 50 − 18
  await expect(main.getByTestId('credits-held')).toContainText('50');
  await expect(main.getByTestId('credits-consumed')).toContainText('18');

  // 26 + HOLD/SETTLE/RELEASE 3 条 = 29 条
  await expect(main.getByText('共 29 条')).toBeVisible();
  const rows = main.locator('.ant-table-tbody tr.ant-table-row');
  await expect(rows).toHaveCount(20);
  await main.getByRole('listitem', { name: '2', exact: true }).click();
  await expect(rows).toHaveCount(9);
  await expect(rows.last()).toContainText('注册赠送');

  await main.getByRole('tab', { name: '用量统计' }).click();
  const usageRows = main
    .getByRole('tabpanel', { name: '用量统计' })
    .getByRole('row')
    .filter({ has: page.getByRole('cell') });
  await expect(usageRows).toHaveCount(1);
  const usageRow = usageRows.first();
  await expect(usageRow).toContainText('mock/mock-model');
  await expect(usageRow).toContainText('12,000');
  await expect(usageRow).toContainText('18');
});

test('未登录访问积分账户跳转登录页', async ({ page }) => {
  await page.goto('/account/credits');
  await expect(page).toHaveURL(/\/login\?returnTo=%2Faccount%2Fcredits$/);
});
