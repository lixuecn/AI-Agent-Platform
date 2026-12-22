import { expect, test } from '@playwright/test';
import { registerViaApi } from './helpers';

const NAV = [{ label: '工作台', path: '/dashboard' }];

test('首页显示服务正常', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle('首页 - Agent Studio');
  await expect(page.getByText('服务正常')).toBeVisible();
});

test('登录后导航可到达全部占位页面且标题正确', async ({ page }) => {
  await registerViaApi(page, 'nav');
  await page.goto('/');
  const nav = page.getByRole('navigation');
  for (const item of NAV) {
    await nav.getByRole('link', { name: item.label, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${item.path}$`));
    await expect(page).toHaveTitle(`${item.label} - Agent Studio`);
    await expect(page.getByText('建设中')).toBeVisible();
  }
  // 工作流已在 15 实现
  await nav.getByRole('link', { name: '工作流', exact: true }).click();
  await expect(page).toHaveURL(/\/workflows$/);
  await expect(page).toHaveTitle('工作流 - Agent Studio');
  await expect(page.getByText('建设中')).toHaveCount(0);
  // Jobs 大厅已在 13 实现
  await nav.getByRole('link', { name: 'Jobs 大厅', exact: true }).click();
  await expect(page).toHaveTitle('Jobs 大厅 - Agent Studio');
  await expect(page.getByText('建设中')).toHaveCount(0);
  // Agent 市场已在 12 实现
  await nav.getByRole('link', { name: 'Agent 市场', exact: true }).click();
  await expect(page).toHaveTitle('Agent 市场 - Agent Studio');
  await expect(page.getByText('建设中')).toHaveCount(0);
  // 积分账户已在 03 实现
  await nav.getByRole('link', { name: '积分账户', exact: true }).click();
  await expect(page).toHaveTitle('积分账户 - Agent Studio');
  await expect(page.getByText('建设中')).toHaveCount(0);
  // 06 REQ-006：普通用户导航不含开发者中心与管理后台
  await expect(nav.getByRole('link', { name: '开发者中心' })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: '管理后台' })).toHaveCount(0);
});

test('未知路径显示页面不存在', async ({ page }) => {
  await page.goto('/no-such-page');
  await expect(page).toHaveTitle('页面不存在 - Agent Studio');
  await expect(page.getByText('页面不存在')).toBeVisible();
});

test('Tab 键可聚焦导航链接并显示焦点样式', async ({ page }) => {
  await page.goto('/');
  let found = false;
  for (let i = 0; i < 20 && !found; i++) {
    await page.keyboard.press('Tab');
    found = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return !!el && el.closest('nav') !== null && el.tagName === 'A';
    });
  }
  expect(found).toBe(true);
  const outline = await page.evaluate(
    () => getComputedStyle(document.activeElement as Element).outlineStyle,
  );
  expect(outline).not.toBe('none');
});
