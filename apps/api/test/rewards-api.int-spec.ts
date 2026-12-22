import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rewards } from '@agent-studio/database';
import { createTestApp, prismaOf, resetState } from './helpers.js';
import { createDraft, developer, seedCapabilities, withRoles } from './registry-helpers.js';

let app: INestApplication;
beforeAll(async () => {
  ({ app } = await createTestApp());
});
afterAll(() => app.close());
beforeEach(async () => {
  await resetState(app);
  await seedCapabilities(app);
});

/** 开发者通过 API 建草稿，再直接写库生成一个定价版本。 */
async function pricedAgent(email: string, credits: number) {
  const dev = await developer(app, email);
  const { body } = await createDraft(dev);
  const version = await prismaOf(app).agentVersion.create({
    data: {
      agentId: body.id as string,
      version: 1,
      snapshot: {},
      protocolVersion: 'marketplace-http-v1',
      executionMode: 'sync',
      visibility: 'PUBLIC',
      priceMode: 'fixed',
      priceCredits: credits,
      limits: {},
      dataPolicy: 'task-input-only',
    },
  });
  return { dev, agentId: body.id as string, versionId: version.id };
}

/**
 * 16 TASK-001.02 给奖励流水补了任务与报价项外键：建一个真实的报价、任务与 n 个报价项。
 */
async function sources(
  v: { dev: { userId: string }; agentId: string; versionId: string },
  n: number,
) {
  const db = prismaOf(app);
  const version = await db.agentVersion.findUniqueOrThrow({ where: { id: v.versionId } });
  const quote = await db.quote.create({
    data: {
      ownerId: v.dev.userId,
      title: 't',
      description: 'd',
      mode: 'AGENT',
      input: {},
      attachmentIds: [],
      inputDigest: 'x',
      budgetCredits: 1,
      serviceCredits: 1,
      platformFee: 0,
      total: 1,
      feeRuleVersion: 1,
      dataRecipients: [],
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  const ids = Array.from({ length: n }, () => randomUUID());
  await db.quoteItem.createMany({
    data: ids.map((id, i) => ({
      id,
      quoteId: quote.id,
      subtaskKey: `s${i}`,
      capabilityId: 'text.copywrite',
      agentId: v.agentId,
      agentVersionId: v.versionId,
      priceVersionId: version.priceVersionId!,
      serviceCredits: 1,
    })),
  });
  const job = await db.job.create({
    data: {
      ownerId: v.dev.userId,
      title: 't',
      description: 'd',
      mode: 'AGENT',
      input: {},
      budgetCredits: 1,
      quoteId: quote.id,
    },
  });
  return { jobId: job.id, ids };
}

const URL = '/api/v1/developer/rewards';

describe('11 REQ-004 开发者贡献奖励接口', () => {
  it('返回自己的余额、累计发放与流水（来源服务与版本），不含用户身份与任务内容', async () => {
    const a = await pricedAgent('ra@example.com', 100);
    const b = await pricedAgent('rb@example.com', 70);
    const src = await sources(a, 3);
    const jobId = src.jobId;
    const [q1, q2, q3] = src.ids as [string, string, string];
    await rewards.grantRewards(prismaOf(app), [
      { quoteItemId: q1, agentVersionId: a.versionId, serviceCredits: 100, jobId },
      { quoteItemId: q2, agentVersionId: a.versionId, serviceCredits: 100, jobId },
      { quoteItemId: q3, agentVersionId: b.versionId, serviceCredits: 70, jobId },
    ]);
    await rewards.reverseReward(prismaOf(app), {
      quoteItemId: q1,
      reasonCode: 'DISPUTE_OVERTURNED',
      note: '用户 secret-user@example.com 提交的任务内容：机密方案',
    });

    const res = await a.dev.agent.get(URL);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ balance: 100, totalGranted: 200, total: 3, page: 1 });
    expect(res.body.items[0]).toMatchObject({
      type: 'REVERSAL',
      points: -100,
      reasonCode: 'DISPUTE_OVERTURNED',
      agentId: a.agentId,
      version: 1,
      jobId,
    });
    for (const item of res.body.items as Record<string, unknown>[]) {
      expect(Object.keys(item).sort()).toEqual(
        [
          'agentId',
          'agentName',
          'createdAt',
          'id',
          'jobId',
          'points',
          'quoteItemId',
          'reasonCode',
          'serviceCredits',
          'type',
          'version',
        ].sort(),
      );
      expect(item.agentName).toBe('图片 Agent');
    }
    // 冲正的内部说明（可能含用户身份与任务内容）不出现在响应中
    expect(JSON.stringify(res.body)).not.toMatch(/secret-user|机密方案/);
    // 另一位开发者只看到自己的
    const other = await b.dev.agent.get(URL);
    expect(other.body).toMatchObject({ balance: 70, totalGranted: 70, total: 1 });
    expect(other.body.items[0].agentId).toBe(b.agentId);
  });

  it('分页与日期筛选；没有奖励时余额为 0', async () => {
    const a = await pricedAgent('rp@example.com', 10);
    const src = await sources(a, 3);
    await rewards.grantRewards(
      prismaOf(app),
      src.ids.map((quoteItemId) => ({
        quoteItemId,
        agentVersionId: a.versionId,
        serviceCredits: 10,
      })),
    );
    const page2 = await a.dev.agent.get(`${URL}?page=2&pageSize=2`);
    expect(page2.body).toMatchObject({ total: 3, page: 2, pageSize: 2 });
    expect(page2.body.items).toHaveLength(1);
    const future = new Date(Date.now() + 3600_000).toISOString();
    const none = await a.dev.agent.get(`${URL}?from=${encodeURIComponent(future)}`);
    expect(none.body).toMatchObject({ total: 0, items: [], balance: 30 });
    const fresh = await developer(app, 'rz@example.com');
    expect((await fresh.agent.get(URL)).body).toMatchObject({
      balance: 0,
      totalGranted: 0,
      total: 0,
    });
  });

  it('权限与参数：普通用户 403；未登录 401；时间范围不合法 400', async () => {
    const user = await withRoles(app, 'ru@example.com', ['USER']);
    expect((await user.agent.get(URL)).status).toBe(403);
    expect((await request(app.getHttpServer()).get(URL)).status).toBe(401);
    const dev = await developer(app, 'rv@example.com');
    const bad = await dev.agent.get(
      `${URL}?from=${encodeURIComponent('2027-01-02T00:00:00Z')}&to=${encodeURIComponent('2027-01-01T00:00:00Z')}`,
    );
    expect(bad.status).toBe(400);
    expect((await dev.agent.get(`${URL}?page=0`)).status).toBe(400);
  });
});
