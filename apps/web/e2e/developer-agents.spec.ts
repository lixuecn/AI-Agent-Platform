import { expect, type Page, test } from '@playwright/test';
import { CSRF_COOKIE, CSRF_HEADER } from '@agent-studio/contracts';
import { createPrismaClient, registry } from '@agent-studio/database';
import { rootEnv } from '../../../vitest.env.mjs';
import { registerViaApi } from './helpers';

/** 通过接口注册后直接写库成为已获批开发者，并补齐能力字典。 */
async function becomeDeveloper(page: Page, prefix: string): Promise<void> {
  const email = await registerViaApi(page, prefix);
  const me = await (await page.request.get('/api/v1/users/me')).json();
  const prisma = createPrismaClient(rootEnv().DATABASE_URL_TEST!);
  try {
    await registry.seedCapabilities(prisma);
    await prisma.developerProfile.create({
      data: {
        userId: me.id,
        displayName: email,
        displayNameKey: email,
        contactEmail: email,
        serviceIntro: 'E2E 开发者服务说明',
        status: 'APPROVED',
      },
    });
    await prisma.user.update({ where: { id: me.id }, data: { roles: ['USER', 'DEVELOPER'] } });
  } finally {
    await prisma.$disconnect();
  }
}

async function pick(page: Page, label: string, option: string) {
  await page.getByLabel(label).click();
  await page.locator('.ant-select-item-option', { hasText: option }).first().click();
  await page.keyboard.press('Escape');
}

async function fillBasics(page: Page, name: string) {
  await page.getByLabel('服务名称').fill(name);
  await page.getByLabel('描述').fill('根据提示词生成营销文案');
  await pick(page, '分类', '文案写作');
  await pick(page, '能力', 'text.copywrite');
}

test('开发者注册草稿 → 列表出现 → 编辑保存 → 提交审核时提示缺少归属验证', async ({ page }) => {
  await becomeDeveloper(page, 'agent-dev');
  await page.goto('/developer/agents');
  await expect(page).toHaveTitle('我的服务 - Agent Studio');
  await expect(page.getByText('还没有注册服务')).toBeVisible();
  await page.getByRole('button', { name: '注册服务' }).click();
  await expect(page).toHaveURL(/\/developer\/agents\/register$/);

  // 第 1 步：名称必填
  await page.getByRole('button', { name: '下一步' }).click();
  await expect(page.getByText('名称不能为空')).toBeVisible();
  const name = `文案 Agent ${Date.now()}`;
  await fillBasics(page, name);
  await page.getByRole('button', { name: '下一步' }).click();

  // 第 2 步：协议与地址（默认同步，mock 地址）
  await page.getByLabel('执行地址').fill('https://agent.example.com/agents/copywriter/tasks');
  await page.getByLabel('健康检查地址').fill('https://other.example.com/health');
  await page.getByRole('button', { name: '下一步' }).click();
  // 前端预检：健康地址必须与执行地址同一主机
  await expect(page.getByText('必须与执行地址使用同一主机')).toBeVisible();
  await page.getByLabel('健康检查地址').fill('https://agent.example.com/health');
  await page.getByRole('button', { name: '下一步' }).click();

  // 第 3–5 步使用默认值
  await expect(page.getByLabel('输入 Schema')).toBeVisible();
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByRole('button', { name: '保存草稿' }).click();

  await expect(page).toHaveURL(/\/developer\/agents\/[0-9a-f-]+\/settings$/);
  await expect(page.getByTestId('agent-name')).toHaveText(name);
  await expect(page.getByTestId('agent-status')).toHaveText('草稿');
  await expect(page.getByTestId('agent-health')).toHaveText('健康：未知');

  // 列表出现
  await page.goto('/developer/agents');
  const row = page.getByRole('row').filter({ hasText: name });
  await expect(row).toContainText('草稿');
  await expect(row).toContainText('—');
  await row.getByRole('link', { name }).click();

  // 编辑保存
  await page.getByLabel('描述').fill('修改后的描述：生成多种风格的营销文案');
  await page.getByRole('button', { name: '保存草稿' }).click();
  await expect(page.getByText('草稿已保存')).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('描述')).toHaveValue('修改后的描述：生成多种风格的营销文案');

  // 提交审核：列出缺少的前置条件
  await page.getByRole('tab', { name: /发布/ }).click();
  const blockers = page.getByTestId('publish-blockers');
  await expect(blockers).toContainText('尚未完成域名归属验证');
  await expect(blockers).toContainText('尚未配置服务访问凭据');
  await expect(blockers).toContainText('尚未进行接口测试');
  await page.getByRole('button', { name: '提交审核' }).click();
  await expect(page.getByText('提交审核的前置条件未满足')).toBeVisible();
  await expect(page.getByTestId('agent-status')).toHaveText('草稿');
});

test('服务端校验失败时跳回对应步骤并在字段下显示错误', async ({ page }) => {
  await becomeDeveloper(page, 'agent-bad');
  await page.goto('/developer/agents/register');
  await fillBasics(page, `坏地址 ${Date.now()}`);
  await page.getByRole('button', { name: '下一步' }).click();
  // http 地址前端宽松预检放行，生产规则由服务端拒绝
  await page.getByLabel('执行地址').fill('http://agent.example.com/run');
  await page.getByLabel('健康检查地址').fill('http://agent.example.com/health');
  for (let i = 0; i < 3; i++) await page.getByRole('button', { name: '下一步' }).click();
  await page.getByRole('button', { name: '保存草稿' }).click();
  await expect(page.getByText('只支持 https 地址').first()).toBeVisible();
  await expect(page.getByLabel('执行地址')).toBeVisible();
  await expect(page).toHaveURL(/\/register$/);
});

test('Schema 不是合法 JSON 或含远程 $ref 时提示', async ({ page }) => {
  await becomeDeveloper(page, 'agent-schema');
  await page.goto('/developer/agents/register');
  await fillBasics(page, `Schema ${Date.now()}`);
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByLabel('输入 Schema').fill('{ not json');
  await page.getByRole('button', { name: '下一步' }).click();
  await expect(page.getByText('不是合法的 JSON')).toBeVisible();
  await page
    .getByLabel('输入 Schema')
    .fill('{"type":"object","properties":{"a":{"$ref":"https://evil.example.com/s.json"}}}');
  await page.getByRole('button', { name: '下一步' }).click();
  await expect(page.getByText('$ref 只能引用本文档内的定义', { exact: false })).toBeVisible();
});

test('普通用户访问注册页显示无权限', async ({ page }) => {
  await registerViaApi(page, 'agent-plain');
  await page.goto('/developer/agents/register');
  await expect(page.getByText('无权限')).toBeVisible();
});

test('CR 回归：未保存不能提交；清空字段保存后重新加载仍为空；其他页面保存后保留本地修改并提示', async ({
  page,
}) => {
  await becomeDeveloper(page, 'agent-dirty');
  const csrf = (await page.context().cookies()).find((c) => c.name === CSRF_COOKIE)!.value;
  const headers = { [CSRF_HEADER]: csrf };
  const created = await page.request.post('/api/v1/developer/agents', {
    headers,
    data: {
      draft: {
        name: `未保存 ${Date.now()}`,
        description: '原始描述',
        authorBio: '原始简介',
        category: 'writing',
        capabilityIds: ['text.copywrite'],
      },
    },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  await page.goto(`/developer/agents/${id}/settings`);

  // 有未保存修改时，发布页禁止提交
  await page.getByLabel('描述').fill('');
  await page.getByLabel('作者简介').fill('');
  await expect(page.getByText('有未保存的修改')).toBeVisible();
  await page.getByRole('tab', { name: /发布/ }).click();
  await expect(page.getByTestId('unsaved-warning')).toBeVisible();
  await expect(page.getByRole('button', { name: '提交审核' })).toBeDisabled();

  // 清空后保存：重新加载仍为空
  await page.getByRole('tab', { name: '配置' }).click();
  await page.getByRole('button', { name: '保存草稿' }).click();
  await expect(page.getByText('草稿已保存')).toBeVisible();
  await page.getByRole('tab', { name: /发布/ }).click();
  await expect(page.getByRole('button', { name: '提交审核' })).toBeEnabled();
  await page.reload();
  await expect(page.getByLabel('描述')).toHaveValue('');
  await expect(page.getByLabel('作者简介')).toHaveValue('');

  // 名称清空不能保存
  await page.getByLabel('服务名称').fill('');
  await page.getByRole('button', { name: '保存草稿' }).click();
  await expect(page.getByText('名称不能为空')).toBeVisible();
  await page.getByLabel('服务名称').fill('本地名称');

  // 另一个页面保存了新版本：本地修改保留，提示载入最新
  const other = await page.request.patch(`/api/v1/developer/agents/${id}`, {
    headers,
    data: { draftRevision: 2, draft: { description: '其他页面写入' } },
  });
  expect(other.status()).toBe(200);
  await page.evaluate(() =>
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true })),
  );
  await expect(page.getByTestId('draft-stale')).toBeVisible();
  await expect(page.getByLabel('服务名称')).toHaveValue('本地名称');
  await page.getByRole('button', { name: '放弃本地修改并载入最新草稿' }).click();
  await expect(page.getByLabel('描述')).toHaveValue('其他页面写入');
  await expect(page.getByTestId('draft-stale')).toHaveCount(0);
});
