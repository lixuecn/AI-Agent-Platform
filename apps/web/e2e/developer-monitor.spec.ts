import { expect, type Page, test } from '@playwright/test';
import { CSRF_COOKIE, CSRF_HEADER } from '@agent-studio/contracts';
import { createPrismaClient } from '@agent-studio/database';
import { rootEnv } from '../../../vitest.env.mjs';
import { becomeDeveloper } from './helpers';

async function createAgent(page: Page): Promise<string> {
  const csrf = (await page.context().cookies()).find((c) => c.name === CSRF_COOKIE)!.value;
  const res = await page.request.post('/api/v1/developer/agents', {
    headers: { [CSRF_HEADER]: csrf },
    data: { draft: { name: `监控 ${Date.now()}`, description: '服务监控', category: 'writing' } },
  });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

/** 直接写测试库：发布版本 1（并发上限 3），探测历史显示连续失败后离线，并占用 1 个并发。 */
async function publishOffline(agentId: string) {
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
        priceMode: 'free',
        priceCredits: 0,
        limits: { maxConcurrency: 3, timeoutSeconds: 60 },
        dataPolicy: 'task-input-only',
        endpoint: {
          create: {
            agentId,
            executeUrl: 'https://agent.example.com/run',
            healthUrl: 'https://agent.example.com/health',
            host: 'agent.example.com',
          },
        },
      },
    });
    await prisma.agent.update({
      where: { id: agentId },
      data: {
        status: 'PUBLISHED',
        draftStatus: 'CLEAN',
        currentVersionId: version.id,
        visibility: 'PUBLIC',
      },
    });
    const now = Date.now();
    await prisma.agentHealthCheck.createMany({
      data: [0, 1, 2, 3].map((i) => ({
        agentId,
        agentVersionId: version.id,
        ok: i === 3,
        status: i === 0 ? ('OFFLINE' as const) : ('HEALTHY' as const),
        latencyMs: i === 3 ? 15 : 5000,
        reason: i === 3 ? null : '健康接口返回 HTTP 503',
        observedAt: new Date(now - i * 60_000),
      })),
    });
    await prisma.agentHealthState.create({
      data: {
        agentId,
        agentVersionId: version.id,
        status: 'OFFLINE',
        reason: '连续 3 次健康探测失败',
        nextProbeAt: new Date(now + 45_000),
      },
    });
    await prisma.serviceLease.create({
      data: {
        invocationId: `e2e-${agentId}`,
        agentId,
        fencingToken: 1n,
        expiresAt: new Date(now + 600_000),
      },
    });
  } finally {
    await prisma.$disconnect();
  }
}

test('服务监控：显示离线状态与原因、探测历史、当前并发；从服务配置页进入；他人不可查看', async ({
  page,
  browser,
}) => {
  await becomeDeveloper(page, 'monitor');
  const id = await createAgent(page);
  await publishOffline(id);

  await page.goto(`/developer/agents/${id}/settings`);
  await page.getByRole('link', { name: '服务监控' }).click();
  await expect(page).toHaveURL(new RegExp(`/developer/agents/${id}/monitor$`));
  await expect(page.getByTestId('monitor-health')).toContainText('离线');
  await expect(page.getByTestId('monitor-health-reason')).toHaveText('连续 3 次健康探测失败');
  await expect(page.getByTestId('monitor-concurrency')).toContainText('1');
  await expect(page.getByTestId('monitor-concurrency')).toContainText('/ 3');
  const rows = page.getByTestId('monitor-checks').locator('tbody tr');
  await expect(rows).toHaveCount(4);
  await expect(rows.first()).toContainText('失败');
  await expect(rows.first()).toContainText('健康接口返回 HTTP 503');
  await expect(rows.first()).toContainText('v1');

  // 服务列表同样显示离线
  await page.goto('/developer/agents');
  await expect(page.getByRole('row', { name: /监控/ })).toContainText('离线');

  const other = await browser.newPage();
  try {
    await becomeDeveloper(other, 'monitor-other');
    await other.goto(`/developer/agents/${id}/monitor`);
    await expect(other.getByTestId('monitor-health')).toHaveCount(0);
    await expect(other.getByText('资源不存在')).toBeVisible();
  } finally {
    await other.close();
  }
});
