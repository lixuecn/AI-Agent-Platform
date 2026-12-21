import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createPrismaClient, credentials, pricing, registry } from '@agent-studio/database';
import { rootEnv } from '../../../vitest.env.mjs';
import { PROVIDER_PORT, PROVIDER_TOKEN } from '../playwright.config';
import { registerViaApi } from './helpers';

/**
 * 直接写库发布一个指向 05 示例服务（mock 模式）文案接口的服务：
 * 凭据用 E2E 主密钥加密并授权给 127.0.0.1，Worker 调用时解密。
 */
async function publishCopywriter(tag: string, maxConcurrency = 3): Promise<string> {
  const prisma = createPrismaClient(rootEnv().DATABASE_URL_TEST!);
  try {
    await registry.seedCapabilities(prisma);
    await pricing.ensureDefaultFeeRule(prisma);
    const dev = await prisma.user.create({
      data: {
        email: `jobs-dev-${tag}@example.com`,
        passwordHash: 'x',
        nickname: 'dev',
        roles: ['USER', 'DEVELOPER'],
        developerProfile: {
          create: {
            displayName: `文案工作室 ${tag}`,
            displayNameKey: `文案工作室 ${tag}`,
            contactEmail: 'dev@example.com',
            serviceIntro: 'E2E',
            status: 'APPROVED',
          },
        },
      },
    });
    const agent = await prisma.agent.create({
      data: { developerId: dev.id, name: `文案助手 ${tag}`, draft: {}, draftStatus: 'CLEAN' },
    });
    const cred = await credentials.putCredential(
      prisma,
      credentials.createEnvKeyWrapper(process.env.E2E_CREDENTIALS_MASTER_KEY!),
      {
        developerId: dev.id,
        agentId: agent.id,
        host: '127.0.0.1',
        secret: PROVIDER_TOKEN,
        expectedRevision: 0,
      },
    );
    const inputSchema = {
      type: 'object',
      required: ['prompt'],
      additionalProperties: false,
      properties: {
        prompt: { type: 'string', title: '文案主题', minLength: 1, maxLength: 4000 },
        tone: { type: 'string', title: '语气', maxLength: 100 },
      },
    };
    const base = `http://127.0.0.1:${PROVIDER_PORT}`;
    const version = await prisma.agentVersion.create({
      data: {
        agentId: agent.id,
        version: 1,
        snapshot: {
          name: `文案助手 ${tag}`,
          description: `为电商写种草文案 ${tag}`,
          category: 'writing',
          tags: [tag],
          inputSchema,
          outputSchema: { type: 'object' },
          idempotencySupported: true,
          allowedArtifactTypes: ['text'],
          timeoutSeconds: 60,
        },
        protocolVersion: 'marketplace-http-v1',
        executionMode: 'sync',
        visibility: 'PUBLIC',
        priceMode: 'fixed',
        priceCredits: 30,
        limits: { maxConcurrency, timeoutSeconds: 60 },
        dataPolicy: 'task-input-only',
        credentialRef: cred.credentialRef,
        endpoint: {
          create: {
            agentId: agent.id,
            executeUrl: `${base}/agents/copywriter/tasks`,
            healthUrl: `${base}/health`,
            host: `127.0.0.1:${PROVIDER_PORT}`,
          },
        },
        capabilities: {
          create: [{ capabilityId: 'text.copywrite', inputSchema, outputSchema: {} }],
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

test('13 AT-12：发布文案任务 → 报价 → 确认外发 → 提交 → 列表出现 → 详情最终“待验收”，重新打开状态一致', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const tag = randomUUID().slice(0, 8);
  const agentId = await publishCopywriter(tag);
  await registerViaApi(page, 'jobs');

  await page.goto(`/agents/${agentId}`);
  await page.getByRole('link', { name: '使用此服务发布任务' }).click();
  await expect(page).toHaveURL(new RegExp(`/jobs/new\\?agentId=${agentId}`));
  await expect(page.getByText(`文案助手 ${tag}（30 积分）`)).toBeVisible();

  const title = `新品文案 ${tag}`;
  await page.getByLabel('标题').fill(title);
  await page.getByLabel('需求描述').fill('为新品咖啡写一段种草文案');
  await page.getByLabel('文案主题').fill('秋季限定拿铁');
  await page.getByLabel('语气').fill('轻松');
  await page.getByRole('button', { name: '获取报价' }).click();

  // 报价确认：服务费 30 + 平台费 3 = 33；数据接收方与字段
  await expect(page.getByText('报价确认')).toBeVisible();
  await expect(page.getByText('33 积分', { exact: true })).toBeVisible();
  await expect(page.getByText(`文案工作室 ${tag}`)).toBeVisible();
  await expect(page.getByText('输入字段：prompt、tone')).toBeVisible();
  const submit = page.getByRole('button', { name: /确认\s*提交/ });
  await expect(submit).toBeDisabled();
  await page.getByRole('checkbox').check();
  await submit.click();

  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  const jobUrl = page.url();
  await expect(page.getByTestId('job-status')).toHaveText('待验收', { timeout: 30_000 });
  await expect(page.getByTestId('node-output')).not.toBeEmpty();
  await expect(page.getByText('执行完成，等待验收')).toBeVisible();

  // 列表出现
  await page.goto('/jobs');
  const row = page.getByRole('row', { name: new RegExp(title) });
  await expect(row).toBeVisible();
  await expect(row.getByText('待验收')).toBeVisible();

  // 关闭后重新打开：状态一致
  const fresh = await page.context().newPage();
  await fresh.goto(jobUrl);
  await expect(fresh.getByTestId('job-status')).toHaveText('待验收');
  await fresh.close();

  // 积分：冻结 200（验收前保持）
  const account = await (await page.request.get('/api/v1/credits/account')).json();
  expect(account.held).toBe(200);
});

test('13 AT-12：执行期间关闭页面，任务在后台继续执行，重新打开后为“待验收”（CR 第 3 轮 S-03）', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const tag = randomUUID().slice(0, 8);
  const agentId = await publishCopywriter(tag, 1);
  // 占满该服务唯一的并发名额：任务受理后在后台满载等待，保证关闭页面时仍在执行流程中
  const prisma = createPrismaClient(rootEnv().DATABASE_URL_TEST!);
  const blocker = randomUUID();
  try {
    const agent = await prisma.agent.findUniqueOrThrow({ where: { id: agentId } });
    await prisma.serviceLease.create({
      data: {
        invocationId: blocker,
        agentId,
        agentVersionId: agent.currentVersionId,
        fencingToken: BigInt(Date.now()),
        status: 'ACTIVE',
        expiresAt: new Date(Date.now() + 10 * 60_000),
      },
    });

    await registerViaApi(page, 'jobs-bg');
    await page.goto(`/jobs/new?agentId=${agentId}`);
    await expect(page.getByText(`文案助手 ${tag}（30 积分）`)).toBeVisible();
    await page.getByLabel('标题').fill(`后台执行 ${tag}`);
    await page.getByLabel('需求描述').fill('关闭页面后继续执行');
    await page.getByLabel('文案主题').fill('冬季新品');
    await page.getByRole('button', { name: '获取报价' }).click();
    await page.getByRole('checkbox').check();
    await page.getByRole('button', { name: /确认\s*提交/ }).click();
    await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
    const jobUrl = page.url();
    await expect(page.getByTestId('job-status')).not.toHaveText('待验收');
    const context = page.context();
    await page.close();

    // 页面已关闭：放开名额，后台派发继续推进；没有任何详情页打开时就已执行到待验收（CR 第 4 轮 R4-07）
    await prisma.serviceLease.delete({ where: { invocationId: blocker } });
    const jobId = jobUrl.split('/').pop()!;
    await expect
      .poll(async () => (await prisma.job.findUniqueOrThrow({ where: { id: jobId } })).status, {
        timeout: 45_000,
      })
      .toBe('REVIEWING');
    expect(context.pages()).toHaveLength(0);
    const reopened = await context.newPage();
    await reopened.goto(jobUrl);
    await expect(reopened.getByTestId('job-status')).toHaveText('待验收', { timeout: 45_000 });
    await expect(reopened.getByTestId('node-output')).not.toBeEmpty();
  } finally {
    await prisma.serviceLease.deleteMany({ where: { invocationId: blocker } });
    await prisma.$disconnect();
  }
});
