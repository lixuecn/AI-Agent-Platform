import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { credits, usage } from '@agent-studio/database';
import { CreditsService } from '../src/credits/credits.service.js';
import { createTestApp, prismaOf, registerUser, resetState } from './helpers.js';

let app: INestApplication;
const http = () => request(app.getHttpServer());
beforeAll(async () => ({ app } = await createTestApp()));
afterAll(() => app.close());
beforeEach(async () => {
  await resetState(app);
  usage.clearPriceCache();
});

describe('03 REQ-001 注册开户', () => {
  it('注册后账户余额为赠送额，流水 1 条，/users/me 带可用积分', async () => {
    const c = await registerUser(app, 'a@example.com');
    const acc = await c.agent.get('/api/v1/credits/account');
    expect(acc.status).toBe(200);
    expect(acc.body).toEqual({ available: 1000, held: 0, totalConsumed: 0 });
    const ledger = await c.agent.get('/api/v1/credits/ledger');
    expect(ledger.body).toMatchObject({ total: 1, page: 1, pageSize: 20 });
    expect(ledger.body.items[0]).toMatchObject({
      type: 'GRANT_SIGNUP',
      deltaAvailable: 1000,
      deltaHeld: 0,
    });
    expect((await c.agent.get('/api/v1/users/me')).body.availableCredits).toBe(1000);
  });

  it('赠送额可配置为 0', async () => {
    const { app: app0 } = await createTestApp({ CREDITS_SIGNUP_GRANT: '0' });
    try {
      const c = await registerUser(app0, 'zero@example.com');
      expect((await c.agent.get('/api/v1/credits/account')).body.available).toBe(0);
      expect((await c.agent.get('/api/v1/credits/ledger')).body.total).toBe(0);
    } finally {
      await app0.close();
    }
  });

  it('开户失败时注册整体回滚', async () => {
    const prisma = prismaOf(app);
    // 让开户的 INSERT 失败：临时触发器拒绝写入 credit_accounts
    await prisma.$executeRawUnsafe(`CREATE FUNCTION fail_open() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'open failed'; END; $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER fail_open BEFORE INSERT ON credit_accounts FOR EACH ROW EXECUTE FUNCTION fail_open()`,
    );
    try {
      const res = await http()
        .post('/api/v1/auth/register')
        .send({ email: 'rollback@example.com', password: 'Passw0rd123' });
      expect(res.status).toBe(500);
      expect(await prisma.user.count({ where: { email: 'rollback@example.com' } })).toBe(0);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER fail_open ON credit_accounts`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION fail_open()`);
    }
  });
});

describe('03 REQ-007 积分接口', () => {
  it('未登录返回 401', async () => {
    expect((await http().get('/api/v1/credits/account')).status).toBe(401);
    expect((await http().get('/api/v1/credits/ledger')).status).toBe(401);
    expect((await http().get('/api/v1/credits/usage')).status).toBe(401);
  });

  it('只返回当前用户的数据', async () => {
    const a = await registerUser(app, 'a@example.com');
    const b = await registerUser(app, 'b@example.com');
    const prisma = prismaOf(app);
    await usage.createPriceVersion(prisma, {
      models: { 'mock/m': { inputPer1k: 1, outputPer1k: 1 } },
      images: {},
      tools: {},
    });
    const h = await credits.hold(prisma, a.userId, 100, {}, 'job:a');
    await usage.recordUsage(prisma, {
      userId: a.userId,
      holdId: h.hold.id,
      kind: 'LLM',
      provider: 'mock',
      model: 'm',
      inputTokens: 5000,
      outputTokens: 5000,
      idempotencyKey: 'a-1',
    });
    await credits.settle(prisma, h.hold.id, 10);

    expect((await a.agent.get('/api/v1/credits/account')).body).toEqual({
      available: 990,
      held: 0,
      totalConsumed: 10,
    });
    expect((await b.agent.get('/api/v1/credits/account')).body).toEqual({
      available: 1000,
      held: 0,
      totalConsumed: 0,
    });
    expect((await a.agent.get('/api/v1/credits/ledger')).body.total).toBe(4);
    expect((await b.agent.get('/api/v1/credits/ledger')).body.total).toBe(1);

    const ua = await a.agent.get('/api/v1/credits/usage?groupBy=model');
    expect(ua.body).toEqual([
      { key: 'mock/m', calls: 1, inputTokens: 5000, outputTokens: 5000, credits: 10 },
    ]);
    expect((await b.agent.get('/api/v1/credits/usage')).body).toEqual([]);
    const byJob = await a.agent.get('/api/v1/credits/usage?groupBy=job');
    expect(byJob.body).toEqual([
      { key: null, calls: 1, inputTokens: 5000, outputTokens: 5000, credits: 10 },
    ]);
  });

  it('流水分页、类型与日期筛选', async () => {
    const a = await registerUser(app, 'a@example.com');
    const prisma = prismaOf(app);
    for (let i = 0; i < 25; i++) await credits.hold(prisma, a.userId, 1, {}, `h${i}`);

    const p1 = await a.agent.get('/api/v1/credits/ledger');
    expect(p1.body).toMatchObject({ total: 26, page: 1, pageSize: 20 });
    expect(p1.body.items).toHaveLength(20);
    const p2 = await a.agent.get('/api/v1/credits/ledger?page=2');
    expect(p2.body.items).toHaveLength(6);
    const ids = new Set([...p1.body.items, ...p2.body.items].map((r: { id: string }) => r.id));
    expect(ids.size).toBe(26);

    const grants = await a.agent.get('/api/v1/credits/ledger?type=GRANT_SIGNUP');
    expect(grants.body.total).toBe(1);

    const future = new Date(Date.now() + 86_400_000).toISOString();
    expect((await a.agent.get(`/api/v1/credits/ledger?from=${future}`)).body.total).toBe(0);
    const past = new Date(Date.now() - 86_400_000).toISOString();
    expect((await a.agent.get(`/api/v1/credits/ledger?from=${past}&to=${future}`)).body.total).toBe(
      26,
    );
  });

  it('非法查询参数返回 400', async () => {
    const a = await registerUser(app, 'a@example.com');
    for (const q of [
      'type=NOPE',
      'page=0',
      'pageSize=101',
      'from=yesterday',
      `from=${new Date().toISOString()}&to=2000-01-01T00:00:00Z`,
    ]) {
      const res = await a.agent.get(`/api/v1/credits/ledger?${q}`);
      expect(res.status, q).toBe(400);
      expect(res.body.code).toBe('VALIDATION_FAILED');
    }
    expect((await a.agent.get('/api/v1/credits/usage?groupBy=user')).status).toBe(400);
  });
});

describe('03 REQ-005.02 管理员调整（服务层）', () => {
  it('调整流水与审计记录同时存在；扣减超过余额被拒绝且不写审计', async () => {
    const a = await registerUser(app, 'a@example.com');
    const admin = await registerUser(app, 'admin@example.com');
    const svc = app.get(CreditsService);
    const prisma = prismaOf(app);
    await svc.adjust({
      userId: a.userId,
      delta: 50,
      reason: '活动补偿',
      actorId: admin.userId,
      businessKey: 'adj:1',
    });
    expect((await a.agent.get('/api/v1/credits/account')).body.available).toBe(1050);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'credits.adjust' } });
    expect(audit).toMatchObject({ actorId: admin.userId, resourceId: a.userId });
    expect(audit.metadata).toMatchObject({ delta: 50, reason: '活动补偿' });

    await expect(
      svc.adjust({
        userId: a.userId,
        delta: -5000,
        reason: '扣减',
        actorId: admin.userId,
        businessKey: 'adj:2',
      }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_CREDITS' });
    expect(await prisma.auditLog.count({ where: { action: 'credits.adjust' } })).toBe(1);
  });

  it('同一业务键重试不重复写审计（CR）', async () => {
    const a = await registerUser(app, 'retry@example.com');
    const svc = app.get(CreditsService);
    const input = {
      userId: a.userId,
      delta: 5,
      reason: '重试',
      actorId: a.userId,
      businessKey: 'adj:retry',
    };
    await Promise.all([svc.adjust(input), svc.adjust(input), svc.adjust(input)]);
    expect((await a.agent.get('/api/v1/credits/account')).body.available).toBe(1005);
    expect(await prismaOf(app).auditLog.count({ where: { action: 'credits.adjust' } })).toBe(1);
  });

  it('单次调整上限取自 CREDITS_ADMIN_ADJUST_MAX', async () => {
    const { app: app2 } = await createTestApp({ CREDITS_ADMIN_ADJUST_MAX: '10' });
    try {
      const a = await registerUser(app2, 'cap@example.com');
      await expect(
        app2.get(CreditsService).adjust({
          userId: a.userId,
          delta: 11,
          reason: 'x',
          actorId: a.userId,
          businessKey: 'cap',
        }),
      ).rejects.toMatchObject({ code: 'ADJUST_LIMIT_EXCEEDED' });
    } finally {
      await app2.close();
    }
  });
});
