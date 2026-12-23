import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { AGENT_DRAFT_DEFAULTS, type Role } from '@agent-studio/contracts';
import { createPrismaClient, credentials, pricing, registry } from '@agent-studio/database';
import { rootEnv } from '../../../vitest.env.mjs';
import { registerViaApi } from './helpers';
import { createJobViaApi, publishStubAgent, startStubAgent, type StubAgent } from './stub-agent';

const db = () => createPrismaClient(rootEnv().DATABASE_URL_TEST!);

/**
 * E2E 共用一个库（CR 第二批 I-06）：本文件的服务用其他用例都不匹配的能力 code.generate，
 * 并在每个用例结束（无论成败）后暂停，避免按能力匹配的用例（如 15 工作流模板）选中它们
 */
const ISOLATED_CAPABILITY = 'code.generate';
const created: string[] = [];
test.afterEach(async () => {
  if (created.length === 0) return;
  const ids = created.splice(0);
  const prisma = db();
  try {
    await prisma.agent.updateMany({
      where: { id: { in: ids }, status: 'PUBLISHED' },
      data: { status: 'PAUSED' },
    });
  } finally {
    await prisma.$disconnect();
  }
});

/** 以当前页面会话注册一个账号并赋予角色，返回用户 ID */
async function signUpAs(page: Page, prefix: string, roles: Role[]): Promise<string> {
  await registerViaApi(page, prefix);
  const me = (await (await page.request.get('/api/v1/users/me')).json()) as { id: string };
  if (roles.length > 1 || roles[0] !== 'USER') {
    const prisma = db();
    try {
      await prisma.user.update({ where: { id: me.id }, data: { roles } });
    } finally {
      await prisma.$disconnect();
    }
  }
  return me.id;
}

/** 待审核的开发者申请 */
async function pendingApplication(tag: string): Promise<{ userId: string; name: string }> {
  const prisma = db();
  const name = `待审开发者 ${tag}`;
  try {
    const u = await prisma.user.create({
      data: {
        email: `apply-${tag}@example.com`,
        passwordHash: 'x',
        nickname: 'apply',
        developerProfile: {
          create: {
            displayName: name,
            displayNameKey: name,
            contactEmail: `apply-${tag}@example.com`,
            serviceIntro: '提供文案生成服务，E2E 审核用',
            status: 'PENDING',
          },
        },
      },
    });
    return { userId: u.id, name };
  } finally {
    await prisma.$disconnect();
  }
}

/**
 * 待审核的首次发布：草稿完整、主机归属已验证、凭据已配置、针对当前草稿的契约测试已通过
 * （07 发布审核在事务内复核的全部前置条件，与开发者经页面提交后的状态一致）。
 */
async function agentInReview(tag: string): Promise<{ id: string; name: string }> {
  const prisma = db();
  const host = `e2e-${tag}.example.com`;
  const name = `待审服务 ${tag}`;
  try {
    await registry.seedCapabilities(prisma);
    await pricing.ensureDefaultFeeRule(prisma);
    const dev = await prisma.user.create({
      data: {
        email: `review-dev-${tag}@example.com`,
        passwordHash: 'x',
        nickname: 'dev',
        roles: ['USER', 'DEVELOPER'],
        developerProfile: {
          create: {
            displayName: `审核工作室 ${tag}`,
            displayNameKey: `审核工作室 ${tag}`,
            contactEmail: 'dev@example.com',
            serviceIntro: 'E2E',
            status: 'APPROVED',
          },
        },
      },
    });
    const agent = await prisma.agent.create({
      data: {
        developerId: dev.id,
        name,
        status: 'IN_REVIEW',
        draftStatus: 'IN_REVIEW',
        reviewRound: 1,
        submittedAt: new Date(),
        draft: {
          ...AGENT_DRAFT_DEFAULTS,
          name,
          description: '根据主题生成营销文案',
          category: 'writing',
          capabilityIds: [ISOLATED_CAPABILITY],
          executeUrl: `https://${host}/agents/copy/tasks`,
          healthUrl: `https://${host}/health`,
        },
      },
    });
    await prisma.hostVerification.create({
      data: {
        developerId: dev.id,
        agentId: agent.id,
        host,
        method: 'HTTP',
        challengeValue: randomUUID(),
        status: 'VERIFIED',
        expiresAt: new Date(Date.now() + 3600_000),
        verifiedAt: new Date(),
        validUntil: new Date(Date.now() + 86400_000),
      },
    });
    const cred = await credentials.putCredential(
      prisma,
      credentials.createEnvKeyWrapper(process.env.E2E_CREDENTIALS_MASTER_KEY!),
      {
        developerId: dev.id,
        agentId: agent.id,
        host,
        secret: 'e2e-review-agent-token-0123456789',
        expectedRevision: 0,
      },
    );
    await prisma.agentTestRecord.create({
      data: {
        agentId: agent.id,
        draftRevision: agent.draftRevision,
        mode: 'CONTRACT',
        passed: true,
        durationMs: 120,
        items: [],
        credentialId: cred.credentialRef,
        credentialVersion: cred.version,
        createdById: dev.id,
      },
    });
    return { id: agent.id, name };
  } finally {
    await prisma.$disconnect();
  }
}

test('18 TASK-005：管理员审核通过开发者申请与 Agent 发布', async ({ page }) => {
  const tag = `${Date.now()}`;
  const app = await pendingApplication(tag);
  const agent = await agentInReview(tag);
  created.push(agent.id);
  const adminId = await signUpAs(page, 'admin-review', ['USER', 'ADMIN']);

  // 主导航进入管理后台，默认第一个分区；菜单为全部 11 个分区
  await page.goto('/');
  await page
    .getByRole('navigation', { name: '主导航' })
    .getByRole('link', { name: '管理后台' })
    .click();
  await expect(page).toHaveURL(/\/admin\/users$/);
  const menu = page.getByRole('menu', { name: '管理后台菜单' });
  await expect(menu.getByRole('menuitem')).toHaveCount(11);

  // 开发者审核：通过（审核意见必填）
  await menu.getByRole('menuitem', { name: '开发者审核' }).click();
  const row = page
    .getByTestId('admin-developers-table')
    .getByRole('row', { name: new RegExp(app.name) });
  await row.getByRole('button', { name: '通过' }).click();
  const dialog = page.getByRole('dialog', { name: '通过开发者申请' });
  await dialog.getByRole('button', { name: '通过', exact: true }).click();
  await expect(dialog.getByText('请填写理由（至少 5 个字符）')).toBeVisible();
  await dialog.getByLabel('审核意见').fill('资料齐全，同意成为开发者');
  await dialog.getByRole('button', { name: '通过', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(row).toHaveCount(0);

  // Agent 审核：队列 → 详情（差异、最近测试）→ 通过
  await menu.getByRole('menuitem', { name: 'Agent 审核' }).click();
  await page.getByTestId('admin-agents-queue').getByRole('button', { name: agent.name }).click();
  const detail = page.getByTestId('admin-agent-detail');
  await expect(detail.getByText('首次发布，无对比版本')).toBeVisible();
  await expect(detail.getByTestId('latest-test')).toContainText('通过');
  await page.getByRole('button', { name: '通过', exact: true }).click();
  const approve = page.getByRole('dialog', { name: '通过发布审核' });
  await approve.getByLabel('审核意见').fill('接口测试通过，信息完整');
  await approve.getByRole('button', { name: '通过', exact: true }).click();
  await expect(approve).toBeHidden();
  await expect(detail.getByTestId('agent-status')).toHaveText('已发布');

  const prisma = db();
  try {
    const profile = await prisma.developerProfile.findUniqueOrThrow({
      where: { userId: app.userId },
    });
    expect(profile.status).toBe('APPROVED');
    expect(profile.reviewNote).toBe('资料齐全，同意成为开发者');
    const a = await prisma.agent.findUniqueOrThrow({ where: { id: agent.id } });
    expect(a.status).toBe('PUBLISHED');
    // 审计绑定到具体资源、操作者与结果
    const audits = await prisma.auditLog.findMany({
      where: { resourceId: { in: [app.userId, profile.id, agent.id] }, actorId: adminId },
    });
    const byAction = (action: string) => audits.filter((x) => x.action === action);
    expect(byAction('admin.agent.approve')).toHaveLength(1);
    expect(byAction('admin.agent.approve')[0]!.resourceId).toBe(agent.id);
    expect(byAction('admin.developer.review')).toHaveLength(1);
    // 写操作审计记结果；敏感读取（admin.read.*）另记，不带 result
    for (const a of [...byAction('admin.agent.approve'), ...byAction('admin.developer.review')]) {
      expect((a.metadata as { result?: string }).result).toBe('SUCCEEDED');
    }
  } finally {
    await prisma.$disconnect();
  }
});

test.describe('18 TASK-005：未知结果核对与积分调整', () => {
  let stub: StubAgent;
  test.beforeAll(async () => {
    stub = await startStubAgent();
  });
  test.afterAll(async () => {
    await stub.close();
  });

  test('核对结果不明的调用（判定失败退款），再给用户调整积分', async ({ page }) => {
    test.setTimeout(120_000);
    const tag = `${Date.now()}`;
    stub.set({ text: '', artifacts: [], drop: true });
    const agentId = await publishStubAgent(stub, `adm${tag}`, [ISOLATED_CAPABILITY]);
    created.push(agentId);

    // 用户发起任务：服务方收到请求后断开连接，调用转为结果不明
    const consumerId = await signUpAs(page, 'admin-consumer', ['USER']);
    const { runId } = await createJobViaApi(page, agentId);
    const prisma = db();
    try {
      await expect
        .poll(async () => (await prisma.run.findUniqueOrThrow({ where: { id: runId } })).status, {
          timeout: 60_000,
        })
        .toBe('UNKNOWN_OUTCOME');
      const before = await prisma.creditAccount.findUniqueOrThrow({
        where: { userId: consumerId },
      });
      expect(before.held).toBeGreaterThan(0);
      const invocation = await prisma.agentInvocation.findFirstOrThrow({
        where: { nodeRun: { runId } },
      });

      // 换成管理员（同一页面重新注册登录）
      const adminId = await signUpAs(page, 'admin-ops', ['USER', 'ADMIN']);

      // 工作台“范围内结果不明”卡片跳到未知结果（带同样的日期范围）
      await page.goto('/dashboard?view=admin');
      await page.getByRole('link', { name: '范围内结果不明明细' }).click();
      await expect(page).toHaveURL(/\/admin\/unknown\?outcome=unknown&from=\d{4}-\d{2}-\d{2}&to=/);

      const row = page
        .getByTestId('admin-invocations-table')
        .getByRole('row', { name: new RegExp(`产物服务 adm${tag}`) });
      await row.getByRole('button', { name: '核对' }).click();
      const dialog = page.getByRole('dialog', { name: '核对未知结果' });
      await dialog.getByLabel('服务方未执行或执行失败').check();
      await dialog.getByLabel('证据').fill('服务方书面确认未收到完整请求，没有执行');
      await dialog.getByLabel('理由').fill('按服务方确认判定失败并退款');
      await dialog.getByRole('button', { name: '提交核对' }).click();
      await expect(dialog).toBeHidden();
      await expect(row).toHaveCount(0);

      await expect
        .poll(async () => (await prisma.run.findUniqueOrThrow({ where: { id: runId } })).status, {
          timeout: 30_000,
        })
        .toBe('FAILED');
      await expect
        .poll(
          async () =>
            (await prisma.creditAccount.findUniqueOrThrow({ where: { userId: consumerId } })).held,
          { timeout: 30_000 },
        )
        .toBe(0);
      // 退款：冻结全部回到可用，且有本次运行的释放流水
      const refunded = await prisma.creditAccount.findUniqueOrThrow({
        where: { userId: consumerId },
      });
      expect(refunded.available).toBe(before.available + before.held);
      const release = await prisma.creditLedger.findMany({
        where: { userId: consumerId, runId, type: 'RELEASE' },
      });
      expect(release).toHaveLength(1);
      expect(release[0]!.deltaAvailable).toBe(before.held);
      expect(release[0]!.deltaHeld).toBe(-before.held);

      // 积分调整：从用户流水页发起，理由必填
      await page.goto(`/admin/credits?userId=${consumerId}`);
      await page.getByRole('button', { name: '调整积分' }).click();
      const adjust = page.getByRole('dialog', { name: '调整积分' });
      await adjust.getByLabel('调整额').fill('50');
      await adjust.getByLabel('理由').fill('补偿服务异常造成的等待');
      await adjust.getByRole('button', { name: '调整', exact: true }).click();
      await expect(adjust).toBeHidden();
      await expect(page.getByText('已调整 +50')).toBeVisible();
      await expect(
        page.getByTestId('admin-ledger-table').getByRole('row', { name: /管理员调整/ }),
      ).toContainText('+50');

      const after = await prisma.creditAccount.findUniqueOrThrow({ where: { userId: consumerId } });
      expect(after.available).toBe(refunded.available + 50);

      // 审计：核对绑定该调用、调整绑定该用户，操作者为本管理员且结果成功
      const reconcileAudit = await prisma.auditLog.findMany({
        where: { action: 'admin.invocation.reconcile', resourceId: invocation.id },
      });
      expect(reconcileAudit).toHaveLength(1);
      expect(reconcileAudit[0]!.actorId).toBe(adminId);
      expect((reconcileAudit[0]!.metadata as { result?: string }).result).toBe('SUCCEEDED');
      const adjustAudit = await prisma.auditLog.findMany({
        where: { action: 'admin.credits.adjust', resourceId: consumerId },
      });
      expect(adjustAudit).toHaveLength(1);
      expect(adjustAudit[0]!.actorId).toBe(adminId);
      expect((adjustAudit[0]!.metadata as { result?: string }).result).toBe('SUCCEEDED');

      // 审计页按操作者筛选能看到这两条
      await page.goto(`/admin/audit?actorId=${adminId}`);
      const auditTable = page.getByTestId('admin-audit-table');
      await expect(auditTable).toContainText('admin.invocation.reconcile');
      await expect(auditTable).toContainText('admin.credits.adjust');
    } finally {
      await prisma.$disconnect();
    }
  });
});
