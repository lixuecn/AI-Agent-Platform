import { expect, test } from '@playwright/test';
import { loginViaUi, PASSWORD, registerViaApi, uniqueEmail } from './helpers';

test('注册后进入工作台，页头显示昵称，退出后回到首页', async ({ page }) => {
  await page.goto('/register');
  await expect(page).toHaveTitle('注册 - Agent Studio');
  await page.getByLabel('邮箱').fill(uniqueEmail('reg'));
  await page.getByLabel('密码').fill(PASSWORD);
  await page.getByLabel('昵称（可选）').fill('小测');
  await page.getByRole('main').getByRole('button', { name: '注册', exact: true }).click();

  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByTestId('header-nickname')).toHaveText('小测');

  await page.getByTestId('user-menu').hover();
  await page.getByText('退出登录').click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('banner').getByRole('button', { name: '登录' })).toBeVisible();
});

test('表单校验错误显示在字段下方', async ({ page }) => {
  await page.goto('/register');
  await page.getByLabel('邮箱').fill('not-an-email');
  await page.getByLabel('密码').fill('short');
  await page.getByRole('main').getByRole('button', { name: '注册', exact: true }).click();
  await expect(page.getByText('邮箱格式不正确')).toBeVisible();
  await expect(page.getByText('密码至少 8 位')).toBeVisible();
  await expect(page).toHaveURL(/\/register/);
});

test('未登录访问 /jobs 跳转登录页，登录后回到 /jobs', async ({ page, context }) => {
  const email = await registerViaApi(page, 'ret');
  await context.clearCookies();

  await page.goto('/jobs');
  await expect(page).toHaveURL(/\/login\?returnTo=%2Fjobs$/);
  await loginViaUi(page, email);
  await expect(page).toHaveURL(/\/jobs$/);
  await expect(page).toHaveTitle('Jobs 大厅 - Agent Studio');
});

test('returnTo 为外部地址时登录后回到 /dashboard', async ({ page, context }) => {
  const email = await registerViaApi(page, 'evil');
  await context.clearCookies();

  await page.goto('/login?returnTo=https://evil.com');
  await loginViaUi(page, email);
  await expect(page).toHaveURL(/localhost:\d+\/dashboard$/);
});

test('错误密码提示统一错误信息', async ({ page, context }) => {
  const email = await registerViaApi(page, 'wrong');
  await context.clearCookies();
  await page.goto('/login');
  await loginViaUi(page, email, 'Wrong12345');
  await expect(page.getByRole('alert')).toContainText('邮箱或密码错误');
});

test('个人设置修改昵称后页头显示新昵称', async ({ page }) => {
  await registerViaApi(page, 'nick', '旧昵称');
  await page.goto('/account/profile');
  await expect(page).toHaveTitle('个人设置 - Agent Studio');
  await expect(page.getByText('普通用户')).toBeVisible();
  // 02 REQ-001：注册用户不自动具备开发者身份
  await expect(page.getByText('Agent 开发者')).toHaveCount(0);
  const nickname = page.getByLabel('昵称', { exact: true });
  await nickname.fill('新昵称');
  await page.getByRole('button', { name: '保存昵称' }).click();
  await expect(page.getByTestId('header-nickname')).toHaveText('新昵称');
});

test('普通用户访问 /admin 显示无权限，导航不显示管理后台', async ({ page }) => {
  await registerViaApi(page, 'noadmin');
  await page.goto('/admin');
  await expect(page.getByText('无权限')).toBeVisible();
  await expect(page.getByRole('navigation').getByRole('link', { name: '管理后台' })).toHaveCount(0);
});

test('重置密码页移除地址栏中的令牌，无效令牌提示重新申请', async ({ page }) => {
  await page.goto('/reset-password?token=not-a-real-token');
  await expect(page).toHaveURL(/\/reset-password$/);
  await page.getByLabel('新密码', { exact: true }).fill('NewPassw0rd');
  await page.getByLabel('确认新密码').fill('NewPassw0rd');
  await page.getByRole('main').getByRole('button', { name: '重置密码' }).click();
  await expect(page.getByRole('alert')).toContainText('重置链接无效或已过期');
  await expect(page.getByRole('link', { name: '重新申请' })).toBeVisible();
});
