import type { INestApplication } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RegistryService } from '../src/registry/registry.service.js';
import { staff } from './admin-fixtures.js';
import { createTestApp, prismaOf, resetState } from './helpers.js';
import {
  COMPLETE_DRAFT,
  createDraft,
  developer,
  publishViaApi,
  seedCapabilities,
  stubPrerequisites,
} from './registry-helpers.js';

let app: INestApplication;
beforeAll(async () => ({ app } = await createTestApp()));
afterAll(() => app.close());
let s: Awaited<ReturnType<typeof staff>>;
beforeEach(async () => {
  await resetState(app);
  await seedCapabilities(app);
  s = await staff(app, 'rev');
});
afterEach(() => vi.restoreAllMocks());
const db = () => prismaOf(app);

describe('18 REQ-003 Agent 审核详情', () => {
  it('首次提交：没有发布版本时差异为空；最近一次接口测试针对当前草稿', async () => {
    const dev = await developer(app, `rev-dev-1-${Date.now()}@example.com`);
    stubPrerequisites(app);
    const id = (await createDraft(dev)).body.id as string;
    await dev.post(`/api/v1/developer/agents/${id}/publish`).send({ draftRevision: 1 }).expect(200);
    const res = await s.reviewer.agent.get(`/api/v1/admin/agents/${id}`).expect(200);
    expect(res.body.reviewDiff).toEqual({ baseVersion: null, changedFields: null });
    // 第二批 CR I-03：审核资料含开发者身份与归属验证结果
    expect(res.body.developer).toMatchObject({ status: 'APPROVED' });
    expect(typeof res.body.developer.id).toBe('string');
    expect(res.body.developer.displayName).toEqual(expect.any(String));
    expect(res.body.ownership).toEqual({ host: 'agent.example.com', state: 'VERIFIED' });
    expect(res.body.latestTest).toMatchObject({ passed: true, draftRevision: 1, current: true });
    // 敏感读取审计
    expect(
      await db().auditLog.count({ where: { action: 'admin.read.agent.detail', resourceId: id } }),
    ).toBe(1);
  });

  it('已发布服务的新版本：逐字段列出与当前发布版本的差异（键序无关、默认值不算差异）；测试过期时 current 为 false', async () => {
    const dev = await developer(app, `rev-dev-2-${Date.now()}@example.com`);
    const id = await publishViaApi(app, dev);
    const patch = await dev.patch(`/api/v1/developer/agents/${id}`).send({
      draftRevision: 1,
      draft: { ...COMPLETE_DRAFT, description: '根据描述生成高清图片', priceCredits: 120 },
    });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    const rev = patch.body.draftRevision as number;
    // 测试针对旧草稿：已过期
    stubPrerequisites(app, { test: { passed: true, at: new Date(), draftRevision: rev - 1 } });
    const res = await s.admin.agent.get(`/api/v1/admin/agents/${id}`).expect(200);
    expect(res.body).not.toHaveProperty('draft');
    expect(res.body).not.toHaveProperty('versions');
    expect(res.body.healthHost).toBe('agent.example.com');
    expect(res.body.materials).toMatchObject({
      description: '根据描述生成高清图片',
      priceCredits: 120,
      capabilityIds: COMPLETE_DRAFT.capabilityIds,
    });
    for (const url of [
      COMPLETE_DRAFT.executeUrl,
      COMPLETE_DRAFT.healthUrl,
      COMPLETE_DRAFT.statusUrlTemplate,
    ]) {
      expect(res.text).not.toContain(url);
    }
    const owner = await dev.agent.get(`/api/v1/developer/agents/${id}`).expect(200);
    expect(owner.body.draft.executeUrl).toBe(COMPLETE_DRAFT.executeUrl);
    expect(owner.body.versions[0].snapshot.priceCredits).toBe(100);
    expect(res.body.reviewDiff).toEqual({
      baseVersion: 1,
      changedFields: ['description', 'priceCredits'],
    });
    expect(res.body.latestTest).toMatchObject({
      passed: true,
      draftRevision: rev - 1,
      current: false,
    });
  });
});

describe('18 REQ-002 开发者处置', () => {
  it('撤销开发者身份（理由必填）：其已发布服务自动暂停；REVIEWER 不能撤销', async () => {
    const dev = await developer(app, `rev-dev-3-${Date.now()}@example.com`);
    const id = await publishViaApi(app, dev);
    const profile = await db().developerProfile.findUniqueOrThrow({
      where: { userId: dev.userId },
    });
    const url = `/api/v1/admin/developer-applications/${profile.id}/revoke`;
    expect((await s.reviewer.post(url).send({ reason: '违反平台规则' })).status).toBe(403);
    expect((await s.admin.post(url).send({ reason: '短' })).status).toBe(400);
    expect((await s.admin.post(url).send({ reason: '违反平台规则' })).status).toBe(200);
    expect((await db().agent.findUniqueOrThrow({ where: { id } })).status).toBe('PAUSED');
    const logs = await db().auditLog.findMany({
      where: { action: 'admin.developer.revoke', resourceId: profile.id },
      orderBy: { createdAt: 'asc' },
    });
    // 越权（CR I-02）与理由过短的请求同样记审计：结果分别为 FORBIDDEN、校验失败
    expect(logs.map((l) => l.metadata)).toEqual([
      { reason: '违反平台规则', request: {}, result: 'FORBIDDEN', windowSec: 60 },
      { reason: '短', request: {}, result: 'VALIDATION_FAILED' },
      { reason: '违反平台规则', request: {}, result: 'SUCCEEDED' },
    ]);
    expect(logs.map((l) => l.actorId)).toEqual([s.reviewer.userId, s.admin.userId, s.admin.userId]);
    expect(
      await db().auditLog.findFirst({
        where: { action: 'developer.revoke', resourceId: profile.id },
      }),
    ).toMatchObject({ metadata: { pausedAgents: 1 } });
  });

  it('恢复请求已通过身份守卫，管理员在恢复写入前撤销资格：服务仍暂停且无恢复审计', async () => {
    const dev = await developer(app, `rev-resume-${Date.now()}@example.com`);
    const id = await publishViaApi(app, dev);
    const url = `/api/v1/developer/agents/${id}`;
    await dev.post(`${url}/pause`).expect(200);
    const profile = await db().developerProfile.findUniqueOrThrow({
      where: { userId: dev.userId },
    });
    const service = app.get(RegistryService);
    const resume = service.resume.bind(service);
    // 固定并发顺序，让已通过守卫的请求携带撤销前的身份继续执行。
    vi.spyOn(service, 'resume').mockImplementationOnce(async (user, agentId) => {
      await s.admin
        .post(`/api/v1/admin/developer-applications/${profile.id}/revoke`)
        .send({ reason: '违反平台规则' })
        .expect(200);
      return resume(user, agentId);
    });
    await dev.post(`${url}/resume`).expect(409);
    expect((await db().agent.findUniqueOrThrow({ where: { id } })).status).toBe('PAUSED');
    expect(await db().auditLog.count({ where: { action: 'agent.resume', resourceId: id } })).toBe(
      0,
    );
  });

  /**
   * 19 CR A-I01：恢复与撤销的真实数据库事务竞争。外部事务先锁住开发者申请行，按需要的顺序让两个请求
   * 依次在该行上排队（以 pg_stat_activity 的锁等待数确认已排队），释放后按排队顺序取得锁。
   */
  async function raceOnProfile(
    profileId: string,
    first: () => Promise<unknown>,
    second: () => Promise<unknown>,
  ) {
    const waiting = async () =>
      Number(
        (
          await db().$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND datname = current_database()`
        )[0]!.n,
      );
    const until = async (n: number) => {
      for (let i = 0; i < 200 && (await waiting()) < n; i++)
        await new Promise((r) => setTimeout(r, 25));
      expect(await waiting()).toBeGreaterThanOrEqual(n);
    };
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = db().$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM developer_profiles WHERE id = ${profileId}::uuid FOR UPDATE`;
        locked();
        await held;
      },
      { timeout: 30_000 },
    );
    await isLocked;
    const base = await waiting();
    // supertest 请求在 then 时才发出：Promise.resolve 立即触发
    const a = Promise.resolve(first());
    await until(base + 1);
    const b = Promise.resolve(second());
    await until(base + 2);
    release();
    await holder;
    return Promise.all([a, b]);
  }

  async function pausedAgent(tag: string) {
    const dev = await developer(app, `race-${tag}-${Date.now()}@example.com`);
    const id = await publishViaApi(app, dev);
    await dev.post(`/api/v1/developer/agents/${id}/pause`).expect(200);
    const profile = await db().developerProfile.findUniqueOrThrow({
      where: { userId: dev.userId },
    });
    const resume = () => dev.post(`/api/v1/developer/agents/${id}/resume`);
    const revoke = () =>
      s.admin
        .post(`/api/v1/admin/developer-applications/${profile.id}/revoke`)
        .send({ reason: '违反平台规则' });
    return { id, profile, resume, revoke };
  }

  it('19 CR A-I01：撤销先取得申请行锁、恢复排队：恢复复核失败 409，服务仍暂停', async () => {
    const t = await pausedAgent('revoke-first');
    const [revoke, resume] = (await raceOnProfile(t.profile.id, t.revoke, t.resume)) as {
      status: number;
    }[];
    expect(revoke!.status).toBe(200);
    expect(resume!.status).toBe(409);
    expect((await db().agent.findUniqueOrThrow({ where: { id: t.id } })).status).toBe('PAUSED');
    expect(await db().auditLog.count({ where: { action: 'agent.resume', resourceId: t.id } })).toBe(
      0,
    );
  });

  it('19 CR A-I01：恢复先取得申请行锁、撤销排队：恢复成功，随后撤销把服务暂停', async () => {
    const t = await pausedAgent('resume-first');
    const [resume, revoke] = (await raceOnProfile(t.profile.id, t.resume, t.revoke)) as {
      status: number;
    }[];
    expect(resume!.status).toBe(200);
    expect(revoke!.status).toBe(200);
    expect((await db().agent.findUniqueOrThrow({ where: { id: t.id } })).status).toBe('PAUSED');
    expect(await db().auditLog.count({ where: { action: 'agent.resume', resourceId: t.id } })).toBe(
      1,
    );
    expect(
      await db().auditLog.findFirst({
        where: { action: 'developer.revoke', resourceId: t.profile.id },
      }),
    ).toMatchObject({ metadata: { pausedAgents: 1 } });
  });

  it('19 CR A-I01：恢复与撤销同时发起（多次）：无死锁，结束后服务不处于已发布', async () => {
    for (let i = 0; i < 4; i++) {
      const t = await pausedAgent(`both-${i}`);
      const [resume, revoke] = await Promise.all([t.resume(), t.revoke()]);
      expect(revoke.status).toBe(200);
      expect([200, 409]).toContain(resume.status);
      const agent = await db().agent.findUniqueOrThrow({ where: { id: t.id } });
      expect(agent.status, `第 ${i} 次：恢复 ${resume.status}`).toBe('PAUSED');
      expect(
        await db().auditLog.count({ where: { action: 'agent.resume', resourceId: t.id } }),
      ).toBe(resume.status === 200 ? 1 : 0);
    }
  });

  it('R2-I01：撤销与首次发布审核并发（多次）：结束后开发者已撤销则其服务不处于已发布', async () => {
    for (let i = 0; i < 4; i++) {
      const dev = await developer(app, `rev-dev-race-${i}-${Date.now()}@example.com`);
      stubPrerequisites(app, { test: 'current' });
      const created = await createDraft(dev, { ...COMPLETE_DRAFT, name: `并发服务${i}` });
      const id = created.body.id as string;
      const sub = await dev
        .post(`/api/v1/developer/agents/${id}/publish`)
        .send({ draftRevision: 1 })
        .expect(200);
      const profile = await db().developerProfile.findUniqueOrThrow({
        where: { userId: dev.userId },
      });
      const [approve, revoke] = await Promise.all([
        s.reviewer.post(`/api/v1/admin/agents/${id}/approve`).send({
          draftRevision: sub.body.draftRevision,
          reviewRound: sub.body.reviewRound,
          note: '审核通过发布',
        }),
        s.admin
          .post(`/api/v1/admin/developer-applications/${profile.id}/revoke`)
          .send({ reason: '违反平台规则' }),
      ]);
      expect(revoke.status).toBe(200);
      expect([200, 409]).toContain(approve.status);
      const agent = await db().agent.findUniqueOrThrow({ where: { id } });
      expect(agent.status, `第 ${i} 次：审核 ${approve.status}`).not.toBe('PUBLISHED');
      if (approve.status === 200) expect(agent.status).toBe('PAUSED');
    }
  });

  it('CR I-05：撤销后审核中的首次发布不能通过；已禁用的已发布服务解除禁用后为暂停而不是发布', async () => {
    const dev = await developer(app, `rev-dev-4-${Date.now()}@example.com`);
    const published = await publishViaApi(app, dev);
    await s.admin
      .post(`/api/v1/admin/agents/${published}/disable`)
      .send({ reason: '风险处置禁用' })
      .expect(204);
    const created = await createDraft(dev, { ...COMPLETE_DRAFT, name: '待审核的第二个服务' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const pending = created.body.id as string;
    await dev
      .post(`/api/v1/developer/agents/${pending}/publish`)
      .send({ draftRevision: 1 })
      .expect(200);
    const profile = await db().developerProfile.findUniqueOrThrow({
      where: { userId: dev.userId },
    });
    await s.admin
      .post(`/api/v1/admin/developer-applications/${profile.id}/revoke`)
      .send({ reason: '违反平台规则' })
      .expect(200);
    expect(await db().agent.findUniqueOrThrow({ where: { id: published } })).toMatchObject({
      status: 'DISABLED',
      disabledFromStatus: 'PAUSED',
    });
    // 审核员批准首次发布：开发者身份已失效 → 409，Agent 不发布
    const detail = (await s.reviewer.agent.get(`/api/v1/admin/agents/${pending}`).expect(200)).body;
    const approve = await s.reviewer.post(`/api/v1/admin/agents/${pending}/approve`).send({
      draftRevision: detail.draftRevision,
      reviewRound: detail.reviewRound,
      note: '审核通过发布',
    });
    expect(approve.status).toBe(409);
    expect((await db().agent.findUniqueOrThrow({ where: { id: pending } })).status).not.toBe(
      'PUBLISHED',
    );
    // 解除禁用：回到暂停
    await s.admin
      .post(`/api/v1/admin/agents/${published}/enable`)
      .send({ reason: '处置结束解除禁用' })
      .expect(204);
    expect((await db().agent.findUniqueOrThrow({ where: { id: published } })).status).toBe(
      'PAUSED',
    );
  });
});
