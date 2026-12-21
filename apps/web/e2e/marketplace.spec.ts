import { expect, type Page, test } from '@playwright/test';
import { createPrismaClient, registry } from '@agent-studio/database';
import { rootEnv } from '../../../vitest.env.mjs';
import { becomeDeveloper, loginViaUi, registerViaApi } from './helpers';

interface Spec {
  name: string;
  description: string;
  category: string;
  capabilityId: string;
  executionMode: 'sync' | 'async';
  priceCredits: number;
  tags: string[];
}

/**
 * 直接写测试库生成一个已发布的公开 Agent（冻结版本 + 有效凭据 + Endpoint），
 * 与 07 可执行判定的数据库夹具一致：E2E 环境无法完成真实的归属验证与接口测试。
 */
async function publishInDb(developerId: string, s: Spec): Promise<string> {
  const prisma = createPrismaClient(rootEnv().DATABASE_URL_TEST!);
  try {
    await registry.seedCapabilities(prisma);
    const host = 'agent.example.com';
    const agent = await prisma.agent.create({
      data: { developerId, name: s.name, draft: {}, draftStatus: 'CLEAN' },
    });
    const credential = await prisma.agentCredential.create({
      data: {
        agentId: agent.id,
        developerId,
        maskedTail: 'test',
        versions: {
          create: {
            version: 1,
            host,
            ciphertext: new Uint8Array([1]),
            iv: new Uint8Array(12),
            authTag: new Uint8Array(16),
            wrappedKey: new Uint8Array(60),
            keyVersion: 1,
            maskedTail: 'test',
          },
        },
      },
    });
    const inputSchema = {
      type: 'object',
      required: ['prompt'],
      properties: { prompt: { type: 'string', title: '需求描述', minLength: 1, maxLength: 2000 } },
      examples: [{ prompt: '为新品咖啡写一段文案' }],
    };
    const version = await prisma.agentVersion.create({
      data: {
        agentId: agent.id,
        version: 1,
        snapshot: {
          name: s.name,
          description: s.description,
          category: s.category,
          tags: s.tags,
          inputSchema,
          outputSchema: { type: 'object', description: '返回生成的文本' },
          dataPolicyNote: '调用结束后删除输入',
        },
        protocolVersion: 'marketplace-http-v1',
        executionMode: s.executionMode,
        visibility: 'PUBLIC',
        priceMode: 'fixed',
        priceCredits: s.priceCredits,
        limits: { maxConcurrency: 3, timeoutSeconds: 60 },
        dataPolicy: 'task-input-only',
        credentialRef: credential.id,
        endpoint: {
          create: {
            agentId: agent.id,
            executeUrl: `https://${host}/agents/e2e/tasks`,
            healthUrl: `https://${host}/health`,
            host,
          },
        },
        capabilities: {
          create: [{ capabilityId: s.capabilityId, inputSchema, outputSchema: {} }],
        },
      },
    });
    await prisma.agent.update({
      where: { id: agent.id },
      data: { status: 'PUBLISHED', currentVersionId: version.id, visibility: 'PUBLIC' },
    });
    return agent.id;
  } finally {
    await prisma.$disconnect();
  }
}

async function seedTwo(page: Page) {
  const tag = `e2e${Date.now().toString(36)}`;
  await becomeDeveloper(page, 'market-dev');
  const me = (await (await page.request.get('/api/v1/users/me')).json()) as { id: string };
  const copy = await publishInDb(me.id, {
    name: `文案助手 ${tag}`,
    description: `为电商写种草文案 ${tag}`,
    category: 'writing',
    capabilityId: 'text.copywrite',
    executionMode: 'sync',
    priceCredits: 30,
    tags: [tag],
  });
  const poster = await publishInDb(me.id, {
    name: `海报设计 ${tag}`,
    description: `生成活动海报 ${tag}`,
    category: 'design',
    capabilityId: 'image.generate',
    executionMode: 'async',
    priceCredits: 80,
    tags: [tag],
  });
  return { tag, copy, poster };
}

test('游客：首页热门 → 市场搜索与筛选 → 详情 → 发布任务 → 登录 → 回到发布页', async ({ page }) => {
  const { tag, copy } = await seedTwo(page);
  // 准备一个普通用户，然后退回游客身份
  const userEmail = await registerViaApi(page, 'market-user');
  await page.context().clearCookies();

  await page.goto('/');
  const featured = page.getByRole('region', { name: '热门 Agent' });
  await expect(featured.getByText(`文案助手 ${tag}`)).toBeVisible();
  await page.getByRole('link', { name: '浏览 Agent 市场' }).click();
  await expect(page).toHaveURL(/\/agents$/);
  await expect(page).toHaveTitle('Agent 市场 - Agent Studio');

  // 搜索：两个服务都含该标记
  await page.getByLabel('搜索服务').fill(tag);
  await page.getByLabel('搜索服务').press('Enter');
  const cards = page.getByTestId('agent-card');
  await expect(cards).toHaveCount(2);
  // 分类筛选只剩文案
  await page.getByLabel('分类').click();
  await page.locator('.ant-select-dropdown').getByTitle('文案写作').click();
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText(`文案助手 ${tag}`);
  await expect(cards.first()).toContainText('30 积分 / 次');
  await expect(cards.first()).toContainText('暂无可信评分');
  await expect(page).toHaveURL(/category=writing/);
  // 无结果状态
  await page.getByLabel('执行模式').click();
  await page.locator('.ant-select-dropdown').getByTitle('异步').click();
  await expect(page.getByText('没有符合条件的服务')).toBeVisible();
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(page).toHaveURL(/\/agents$/);

  // 详情
  await page.goto(`/agents?keyword=${tag}&category=writing`);
  await cards.first().click();
  await expect(page).toHaveURL(new RegExp(`/agents/${copy}$`));
  await expect(page.getByRole('heading', { name: `文案助手 ${tag}` })).toBeVisible();
  await expect(page.getByText('任务数据将发送给独立服务方处理')).toBeVisible();
  await expect(page.getByText('仅用于本次任务，不保留')).toBeVisible();
  await expect(page.getByRole('cell', { name: /prompt/ })).toBeVisible();
  await expect(page.getByText('为新品咖啡写一段文案')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('agent.example.com');

  // 发布任务：游客先登录，再回到带 agentId 的发布页（预选服务待 13 实现发布页后验证）
  await page.getByRole('link', { name: /使用此服务发布任务/ }).click();
  await expect(page).toHaveURL(/\/login\?returnTo=/);
  await loginViaUi(page, userEmail);
  await expect(page).toHaveURL(new RegExp(`/jobs/new\\?agentId=${copy}$`));
});

test('详情：不存在的服务显示 404 提示；移动端市场单列', async ({ page }) => {
  const { tag } = await seedTwo(page);
  await page.context().clearCookies();
  await page.goto('/agents/00000000-0000-4000-8000-000000000000');
  await expect(page.getByText('服务不存在或未公开')).toBeVisible();

  await page.setViewportSize({ width: 375, height: 900 });
  await page.goto(`/agents?keyword=${tag}`);
  const cards = page.getByTestId('agent-card');
  await expect(cards).toHaveCount(2);
  const [a, b] = [await cards.nth(0).boundingBox(), await cards.nth(1).boundingBox()];
  expect(a!.x).toBeCloseTo(b!.x, 0);
  expect(b!.y).toBeGreaterThan(a!.y + a!.height - 1);
  expect(a!.width).toBeGreaterThan(300);
});
