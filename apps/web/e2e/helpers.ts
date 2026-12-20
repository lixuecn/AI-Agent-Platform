import { expect, type Page } from '@playwright/test';
import { Redis } from 'ioredis';
import { createPrismaClient, registry } from '@agent-studio/database';
import { assertIsolatedRedis, rootEnv } from '../../../vitest.env.mjs';

export const PASSWORD = 'Passw0rd123';

export function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
}

/**
 * 清空测试 Redis 中的注册限流计数（每 IP 每小时 10 次）。
 * 所有 E2E 用例都从同一 IP 注册，总数会超过限额；只在隔离的测试 Redis 上操作。
 */
export async function resetRegisterLimit(): Promise<void> {
  const env = rootEnv();
  const redis = new Redis(assertIsolatedRedis(env.REDIS_URL_TEST, env.REDIS_URL), {
    maxRetriesPerRequest: 1,
  });
  try {
    const keys = await redis.keys('rl:register:ip:*');
    if (keys.length) await redis.del(...keys);
  } finally {
    redis.disconnect();
  }
}

/** 通过接口注册（共享页面的 Cookie），返回邮箱。 */
export async function registerViaApi(
  page: Page,
  prefix: string,
  nickname?: string,
): Promise<string> {
  const email = uniqueEmail(prefix);
  await resetRegisterLimit();
  const res = await page.request.post('/api/v1/auth/register', {
    data: { email, password: PASSWORD, nickname },
  });
  expect(res.status(), await res.text()).toBe(201);
  return email;
}

export async function loginViaUi(page: Page, email: string, password = PASSWORD): Promise<void> {
  await page.getByLabel('邮箱').fill(email);
  await page.getByLabel('密码').fill(password);
  await page.getByRole('main').getByRole('button', { name: '登录', exact: true }).click();
}

/** 通过接口注册后直接写库成为已获批开发者，并补齐能力字典。 */
export async function becomeDeveloper(page: Page, prefix: string): Promise<void> {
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
