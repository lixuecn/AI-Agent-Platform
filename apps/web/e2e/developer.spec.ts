import { type BrowserContext, expect, type Page, request, test } from '@playwright/test';
import { CSRF_COOKIE, CSRF_HEADER, type Role } from '@agent-studio/contracts';
import { createPrismaClient } from '@agent-studio/database';
import { rootEnv } from '../../../vitest.env.mjs';
import { loginViaUi, PASSWORD, registerViaApi, resetRegisterLimit, uniqueEmail } from './helpers';

const BASE_URL = 'http://localhost:4173';

async function setRoles(userId: string, roles: Role[]): Promise<void> {
  const prisma = createPrismaClient(rootEnv().DATABASE_URL_TEST!);
  try {
    await prisma.user.update({ where: { id: userId }, data: { roles } });
  } finally {
    await prisma.$disconnect();
  }
}

/** 以审核员身份（独立的请求上下文）审核申请，替代尚未实现的 18 管理后台界面。 */
async function reviewAs(
  profile: { id: string; revision: number },
  body: { decision: 'APPROVE' | 'REJECT'; note?: string },
): Promise<void> {
  const ctx = await request.newContext({ baseURL: BASE_URL });
  try {
    const email = uniqueEmail('reviewer');
    await resetRegisterLimit();
    const reg = await ctx.post('/api/v1/auth/register', { data: { email, password: PASSWORD } });
    expect(reg.status()).toBe(201);
    await setRoles((await reg.json()).id, ['USER', 'REVIEWER']);
    const csrf = (await ctx.storageState()).cookies.find((c) => c.name === CSRF_COOKIE)!.value;
    const res = await ctx.post(`/api/v1/admin/developer-applications/${profile.id}/review`, {
      data: { ...body, revision: profile.revision },
      headers: { [CSRF_HEADER]: csrf },
    });
    expect(res.status(), await res.text()).toBe(200);
  } finally {
    await ctx.dispose();
  }
}

async function fillApplication(page: Page, displayName: string, serviceIntro: string) {
  await page.getByLabel('开发者显示名').fill(displayName);
  await page.getByLabel('简介（可选）').fill('专注图片生成');
  await page.getByLabel('服务说明').fill(serviceIntro);
  await page.getByRole('button', { name: '提交申请' }).click();
}

async function myProfile(page: Page): Promise<{ id: string; revision: number }> {
  const me = await (await page.request.get('/api/v1/developers/me')).json();
  return me.profile;
}

test('普通用户申请 → 审核通过 → 刷新后看到开发者导航与入口', async ({ page }) => {
  await registerViaApi(page, 'devapply');
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '主导航' });
  await expect(nav.getByRole('link', { name: '工作台' })).toBeVisible();
  await expect(nav.getByRole('link', { name: '开发者中心' })).toHaveCount(0);

  // 个人设置页提供申请入口
  await page.goto('/account/profile');
  await page.getByRole('link', { name: '申请成为开发者' }).click();
  await expect(page).toHaveURL(/\/developer$/);
  await expect(page).toHaveTitle('开发者中心 - Agent Studio');

  // 前端校验
  await page.getByRole('button', { name: '提交申请' }).click();
  await expect(page.getByText('显示名至少 2 个字符')).toBeVisible();
  await expect(page.getByText('服务说明至少 10 个字符')).toBeVisible();

  const name = `E2E Studio ${Date.now()}`;
  await fillApplication(page, name, '提供文案、代码、图片三类 Agent 服务');
  await expect(page.getByTestId('developer-status')).toContainText('申请审核中');

  await reviewAs(await myProfile(page), { decision: 'APPROVE', note: '审核通过同意' });

  await page.reload();
  await expect(nav.getByRole('link', { name: '开发者中心' })).toBeVisible();
  await expect(page.getByTestId('developer-profile')).toContainText(name);
  await expect(page.getByTestId('dev-link-我的服务')).not.toContainText('即将上线');
  await expect(page.getByTestId('dev-link-调用记录')).not.toContainText('即将上线');
  await expect(page.getByTestId('dev-link-接入文档')).not.toContainText('即将上线');

  // 修改资料
  await page.getByLabel('简介', { exact: true }).fill('新的简介');
  await page.getByRole('button', { name: '保存资料' }).click();
  await expect(page.getByTestId('developer-profile')).toContainText('新的简介');

  // 个人设置入口变为开发者中心
  await page.goto('/account/profile');
  await expect(page.getByRole('link', { name: '开发者中心' }).last()).toBeVisible();
  await expect(page.getByRole('link', { name: '申请成为开发者' })).toHaveCount(0);

  // 接入文档入口
  await page.goto('/developer');
  await page.getByTestId('dev-link-接入文档').getByRole('link').click();
  await expect(page).toHaveTitle('Agent 接入文档 - Agent Studio');

  // 旧路径重定向到开发者服务页
  await page.goto('/my/agents');
  await expect(page).toHaveURL(/\/developer\/agents$/);
  await expect(page).toHaveTitle('我的服务 - Agent Studio');
});

test('驳回后显示审核意见，修改后可重新提交', async ({ page }) => {
  await registerViaApi(page, 'devreject');
  await page.goto('/developer');
  await fillApplication(page, `Reject Co ${Date.now()}`, '一个描述不太清楚的服务');
  await expect(page.getByTestId('developer-status')).toContainText('申请审核中');

  await reviewAs(await myProfile(page), { decision: 'REJECT', note: '请补充服务能力说明' });
  await page.reload();
  await expect(page.getByTestId('developer-status')).toContainText('请补充服务能力说明');
  await page.getByLabel('服务说明').fill('补充：提供图片生成（异步）与文案生成（同步）');
  await page.getByRole('button', { name: '提交申请' }).click();
  await expect(page.getByTestId('developer-status')).toContainText('申请审核中');
});

test('显示名已被使用时提示在字段下方', async ({ page, browser }) => {
  const taken = `Taken ${Date.now()}`;
  const other = await browser.newPage();
  await registerViaApi(other, 'devtaken');
  await other.goto('/developer');
  await fillApplication(other, taken, '提供文案生成服务的开发者');
  await expect(other.getByTestId('developer-status')).toBeVisible();
  await other.close();

  await registerViaApi(page, 'devclash');
  await page.goto('/developer');
  await fillApplication(page, taken.toUpperCase(), '提供代码生成服务的开发者');
  await expect(page.getByText('显示名已被使用')).toBeVisible();
});

test('普通用户访问开发者服务页显示无权限，旧路径同样重定向', async ({ page }) => {
  await registerViaApi(page, 'devdenied');
  await page.goto('/my/agents/123/edit');
  await expect(page).toHaveURL(/\/developer\/agents$/);
  await expect(page.getByText('无权限')).toBeVisible();
});

test('游客可以阅读接入文档', async ({ page }) => {
  await page.goto('/docs/agent-protocol');
  await expect(page).toHaveTitle('Agent 接入文档 - Agent Studio');
  await expect(page.getByText('marketplace-http-v1').first()).toBeVisible();
  await expect(page.locator('pre[data-example="syncResult"]')).toContainText('"SUCCEEDED"');
  await expect(page.getByRole('heading', { name: 'legacy-messages 兼容模式' })).toBeVisible();
});

/** 通过接口完成注册、申请与审核通过，返回邮箱（共享页面的 Cookie）。 */
async function approvedDeveloperViaApi(
  page: Page,
  prefix: string,
  displayName: string,
  nickname?: string,
) {
  const email = await registerViaApi(page, prefix, nickname);
  const csrf = (await page.context().cookies()).find((c) => c.name === CSRF_COOKIE)!.value;
  const me = await (await page.request.get('/api/v1/users/me')).json();
  const res = await page.request.post('/api/v1/developers/me', {
    data: { expectedUserId: me.id, displayName, serviceIntro: '用于跨标签页测试的开发者服务' },
    headers: { [CSRF_HEADER]: csrf },
  });
  expect(res.status(), await res.text()).toBe(201);
  await reviewAs(await myProfile(page), { decision: 'APPROVE', note: '审核通过同意' });
  return email;
}

test('另一个标签页切换账号后，旧页面保存资料被拒绝，不会写到新账号', async ({ page, context }) => {
  const stamp = Date.now();
  await approvedDeveloperViaApi(page, 'tab-b', `Tab B ${stamp}`);
  await context.clearCookies();
  await approvedDeveloperViaApi(page, 'tab-a', `Tab A ${stamp}`);
  await page.goto('/developer');
  await expect(page.getByTestId('developer-profile')).toContainText(`Tab A ${stamp}`);

  // 第二个标签页：退出 A，登录 B
  const other = await context.newPage();
  const csrf = (await context.cookies()).find((c) => c.name === CSRF_COOKIE)!.value;
  expect(
    (await other.request.post('/api/v1/auth/logout', { headers: { [CSRF_HEADER]: csrf } })).ok(),
  ).toBe(true);
  expect((await other.request.get('/api/v1/users/me')).status()).toBe(401);
  await context.clearCookies();
  await other.goto('/login');
  // 重新登录 B 需要邮箱：从数据库取
  const prisma = createPrismaClient(rootEnv().DATABASE_URL_TEST!);
  const b = await prisma.developerProfile
    .findFirstOrThrow({ where: { displayName: `Tab B ${stamp}` }, include: { user: true } })
    .finally(() => prisma.$disconnect());
  await loginViaUi(other, b.user.email);
  await expect(other).toHaveURL(/\/dashboard$/);
  await other.close();

  // 回到旧页面（仍显示 A 的表单）修改并保存
  await page.getByLabel('简介', { exact: true }).fill('来自旧页面');
  await page.getByRole('button', { name: '保存资料' }).click();
  await expect(page.getByText('页面数据已过期，请刷新后重试')).toBeVisible();

  const prisma2 = createPrismaClient(rootEnv().DATABASE_URL_TEST!);
  const after = await prisma2.developerProfile
    .findFirstOrThrow({ where: { displayName: `Tab B ${stamp}` } })
    .finally(() => prisma2.$disconnect());
  expect(after.bio).not.toBe('来自旧页面');
});

/** 在另一个标签页退出当前账号并登录指定账号。 */
async function switchAccountInOtherTab(context: BrowserContext, email: string): Promise<void> {
  const other = await context.newPage();
  const csrf = (await context.cookies()).find((c) => c.name === CSRF_COOKIE)!.value;
  await other.request.post('/api/v1/auth/logout', { headers: { [CSRF_HEADER]: csrf } });
  await other.goto('/login');
  await loginViaUi(other, email);
  await expect(other).toHaveURL(/\/dashboard$/);
  await other.close();
}

async function profileOf(displayName: string) {
  const prisma = createPrismaClient(rootEnv().DATABASE_URL_TEST!);
  try {
    return await prisma.developerProfile.findFirst({ where: { displayName } });
  } finally {
    await prisma.$disconnect();
  }
}

/** 触发 TanStack Query 的“回到页面”重新读取。 */
async function simulateFocus(page: Page): Promise<void> {
  await page.evaluate(() =>
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true })),
  );
}

test('填写申请期间在其他标签页切换账号，旧页面提交被拒绝，两个账号都不产生申请', async ({
  page,
  context,
}) => {
  const bEmail = await registerViaApi(page, 'apply-b');
  await context.clearCookies();
  await registerViaApi(page, 'apply-a');
  await page.goto('/developer');
  const name = `Apply Switch ${Date.now()}`;
  await page.getByLabel('开发者显示名').fill(name);
  await page.getByLabel('服务说明').fill('这是 A 的服务说明，不应写到 B');

  await switchAccountInOtherTab(context, bEmail);
  await page.getByRole('button', { name: '提交申请' }).click();
  await expect(page.getByText('页面数据已过期，请刷新后重试')).toBeVisible();
  expect(await profileOf(name)).toBeNull();
});

test('两个开发者账号互换后，回到页面时页头与资料一起切换为新账号', async ({ page, context }) => {
  const stamp = Date.now();
  const bEmail = await approvedDeveloperViaApi(page, 'same-b', `Same B ${stamp}`, '开发者B');
  await context.clearCookies();
  await approvedDeveloperViaApi(page, 'same-a', `Same A ${stamp}`, '开发者A');
  await page.goto('/developer');
  await expect(page.getByTestId('header-nickname')).toHaveText('开发者A');
  await expect(page.getByTestId('developer-profile')).toContainText(`Same A ${stamp}`);

  await switchAccountInOtherTab(context, bEmail);
  await simulateFocus(page);
  // 资料与页头同时切换，不会出现“页头是 A、表单是 B”
  await expect(page.getByTestId('developer-profile')).toContainText(`Same B ${stamp}`);
  await expect(page.getByTestId('header-nickname')).toHaveText('开发者B');
  await expect(page.getByLabel('开发者显示名')).toHaveValue(`Same B ${stamp}`);
});

test('同一账号两个标签页分别修改邮箱与简介，两项修改都保留', async ({ page, context }) => {
  const name = `Two Tabs ${Date.now()}`;
  await approvedDeveloperViaApi(page, 'twotabs', name);
  await page.goto('/developer');
  await expect(page.getByTestId('developer-profile')).toContainText(name);

  // 另一个标签页修改联系邮箱
  const other = await context.newPage();
  await other.goto('/developer');
  await other.getByLabel('联系邮箱').fill('second-tab@example.com');
  await other.getByRole('button', { name: '保存资料' }).click();
  await expect(other.getByTestId('developer-profile')).toContainText('second-tab@example.com');
  await other.close();

  // 第一个标签页先开始编辑简介，回到页面后后台刷新，再保存
  await page.getByLabel('简介', { exact: true }).fill('第一个标签页的简介');
  await simulateFocus(page);
  await expect(page.getByTestId('developer-profile')).toContainText('second-tab@example.com');
  await expect(page.getByLabel('联系邮箱')).toHaveValue('second-tab@example.com');
  await expect(page.getByLabel('简介', { exact: true })).toHaveValue('第一个标签页的简介');
  await page.getByRole('button', { name: '保存资料' }).click();
  await expect(page.getByTestId('developer-profile')).toContainText('第一个标签页的简介');

  const row = await profileOf(name);
  expect([row?.contactEmail, row?.bio]).toEqual(['second-tab@example.com', '第一个标签页的简介']);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('换号时旧账号的请求延迟返回，也不会把旧资料显示给新账号', async ({ page, context }) => {
  const stamp = Date.now();
  const bEmail = await approvedDeveloperViaApi(page, 'slow-b', `Slow B ${stamp}`, '慢B');
  await context.clearCookies();
  await approvedDeveloperViaApi(page, 'slow-a', `Slow A ${stamp}`, '慢A');
  await page.goto('/developer');
  await expect(page.getByTestId('developer-profile')).toContainText(`Slow A ${stamp}`);

  // 下一次资料请求立即以 A 的身份发出，但响应延迟 2.5 秒才交给页面
  await page.route(
    '**/api/v1/developers/me',
    async (route) => {
      const response = await route.fetch();
      await sleep(2500);
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await simulateFocus(page);
  await switchAccountInOtherTab(context, bEmail);
  await simulateFocus(page);

  await expect(page.getByTestId('header-nickname')).toHaveText('慢B');
  await expect(page.getByTestId('developer-profile')).toContainText(`Slow B ${stamp}`);
  // 等旧响应返回后仍然是 B
  await sleep(3000);
  await expect(page.getByTestId('developer-profile')).toContainText(`Slow B ${stamp}`);
  await expect(page.getByTestId('developer-profile')).not.toContainText(`Slow A ${stamp}`);
});

test('保存资料期间表单不可编辑，保存后恢复', async ({ page }) => {
  await approvedDeveloperViaApi(page, 'saving', `Saving ${Date.now()}`);
  await page.goto('/developer');
  await page.route('**/api/v1/developers/me', async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    const response = await route.fetch();
    await sleep(1500);
    await route.fulfill({ response });
  });
  await page.getByLabel('简介', { exact: true }).fill('保存中的简介');
  await page.getByRole('button', { name: '保存资料' }).click();
  await expect(page.getByLabel('联系邮箱')).toBeDisabled();
  await expect(page.getByTestId('developer-profile')).toContainText('保存中的简介');
  await expect(page.getByLabel('联系邮箱')).toBeEnabled();
  await page.unroute('**/api/v1/developers/me');
});

test('后台刷新失败时保留表单与未保存的输入，恢复后可重试', async ({ page }) => {
  await approvedDeveloperViaApi(page, 'refresh-fail', `Refresh Fail ${Date.now()}`);
  await page.goto('/developer');
  await expect(page.getByTestId('developer-profile')).toBeVisible();
  await page.getByLabel('简介', { exact: true }).fill('尚未保存的草稿');

  await page.route('**/api/v1/developers/me', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 'SERVICE_UNAVAILABLE',
            message: '服务暂时不可用',
            requestId: 'e2e',
          }),
        })
      : route.continue(),
  );
  await simulateFocus(page);
  await expect(page.getByTestId('developer-refresh-error')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByLabel('简介', { exact: true })).toHaveValue('尚未保存的草稿');

  await page.unroute('**/api/v1/developers/me');
  await page.getByTestId('developer-refresh-error').getByRole('button', { name: '重试' }).click();
  await expect(page.getByTestId('developer-refresh-error')).toHaveCount(0);
  await expect(page.getByLabel('简介', { exact: true })).toHaveValue('尚未保存的草稿');
});
