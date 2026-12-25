import type { INestApplication } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { registry } from '@agent-studio/database';
import { PublishPrerequisites } from '../src/registry/publish.ports.js';
import { RegistryService } from '../src/registry/registry.service.js';
import { type Client, createTestApp, prismaOf, resetState } from './helpers.js';
import {
  COMPLETE_DRAFT,
  createDraft,
  developer,
  seedCapabilities,
  stubPrerequisites,
  withRoles,
} from './registry-helpers.js';

let app: INestApplication;
beforeAll(async () => ({ app } = await createTestApp()));
afterAll(() => app.close());
beforeEach(async () => {
  await resetState(app);
  await seedCapabilities(app);
});
afterEach(() => vi.restoreAllMocks());

const codes = (body: { details?: { path: string }[] }) =>
  (body.details ?? []).map((d) => d.path).filter((p) => !p.startsWith('draft.'));

/** 创建草稿并提交审核（前置条件全部满足）。 */
async function submitted(dev: Client, draft = COMPLETE_DRAFT) {
  stubPrerequisites(app);
  const { body } = await createDraft(dev, draft);
  const res = await dev
    .post(`/api/v1/developer/agents/${body.id}/publish`)
    .send({ draftRevision: 1 });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { id: string; draftRevision: number };
}

describe('07 REQ-003 提交审核前置条件', () => {
  it('默认端口（08/09 未接入）：提交返回 422 并列出未满足项，状态不变', async () => {
    const dev = await developer(app, 'p1@example.com');
    const { body } = await createDraft(dev);
    const res = await dev
      .post(`/api/v1/developer/agents/${body.id}/publish`)
      .send({ draftRevision: 1 });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('PUBLISH_PREREQUISITES_UNMET');
    expect(codes(res.body)).toEqual([
      'OWNERSHIP_NOT_VERIFIED',
      'CREDENTIAL_MISSING',
      'INTERFACE_TEST_MISSING',
    ]);
    const detail = (await dev.agent.get(`/api/v1/developer/agents/${body.id}`)).body;
    expect(detail.status).toBe('DRAFT');
    expect(detail.publishBlockers.map((b: { code: string }) => b.code)).toEqual(codes(res.body));
  });

  it('草稿不完整时列出字段问题；接口测试失败、过期、草稿在测试后修改都不能提交', async () => {
    const dev = await developer(app, 'p2@example.com');
    const { body } = await createDraft(dev, { name: '不完整' });
    const url = `/api/v1/developer/agents/${body.id}/publish`;
    stubPrerequisites(app);
    const res = await dev.post(url).send({ draftRevision: 1 });
    // 没有执行地址时无法确定主机：归属验证与凭据（按主机绑定）都视为未满足
    expect(codes(res.body)).toEqual([
      'DRAFT_INCOMPLETE',
      'OWNERSHIP_NOT_VERIFIED',
      'CREDENTIAL_MISSING',
    ]);
    expect(res.body.details.map((d: { path: string }) => d.path)).toContain('draft.description');

    const full = (await createDraft(dev)).body;
    const fullUrl = `/api/v1/developer/agents/${full.id}/publish`;
    vi.restoreAllMocks();
    stubPrerequisites(app, { test: { passed: false, at: new Date(), draftRevision: 1 } });
    expect(codes((await dev.post(fullUrl).send({ draftRevision: 1 })).body)).toEqual([
      'INTERFACE_TEST_FAILED',
    ]);
    vi.restoreAllMocks();
    // 09 长任务支持：端到端仍在等待
    stubPrerequisites(app, {
      test: { passed: false, pending: true, at: new Date(), draftRevision: 1 },
    });
    expect(codes((await dev.post(fullUrl).send({ draftRevision: 1 })).body)).toEqual([
      'INTERFACE_TEST_PENDING',
    ]);
    vi.restoreAllMocks();
    stubPrerequisites(app, {
      test: { passed: true, at: new Date(Date.now() - 25 * 3600_000), draftRevision: 1 },
    });
    expect(codes((await dev.post(fullUrl).send({ draftRevision: 1 })).body)).toEqual([
      'INTERFACE_TEST_EXPIRED',
    ]);
    vi.restoreAllMocks();
    stubPrerequisites(app, { test: { passed: true, at: new Date(), draftRevision: 1 } });
    await dev
      .patch(`/api/v1/developer/agents/${full.id}`)
      .send({ draftRevision: 1, draft: { tags: ['新'] } });
    expect(codes((await dev.post(fullUrl).send({ draftRevision: 2 })).body)).toEqual([
      'INTERFACE_TEST_OUTDATED',
    ]);
  });

  it('提交成功 → IN_REVIEW；审核中不能修改；旧 draftRevision 提交 409', async () => {
    const dev = await developer(app, 'p3@example.com');
    stubPrerequisites(app);
    const { body } = await createDraft(dev);
    const url = `/api/v1/developer/agents/${body.id}`;
    expect((await dev.post(`${url}/publish`).send({ draftRevision: 0 })).status).toBe(400);
    const ok = await dev.post(`${url}/publish`).send({ draftRevision: 1 });
    expect(ok.body).toMatchObject({
      status: 'IN_REVIEW',
      draftStatus: 'IN_REVIEW',
      publishBlockers: [],
    });
    expect((await dev.patch(url).send({ draftRevision: 1, draft: { name: 'x' } })).status).toBe(
      409,
    );
    expect((await dev.post(`${url}/publish`).send({ draftRevision: 1 })).status).toBe(409);
  });
});

describe('07 REQ-003.03 / REQ-004 审核与版本冻结', () => {
  it('09 长任务支持 CR A-01：审核期间重新测试、端到端仍在等待时批准被拒（即使 passed 为 true）', async () => {
    const dev = await developer(app, 'a-pending@example.com');
    const agent = await submitted(dev);
    vi.restoreAllMocks();
    stubPrerequisites(app, {
      test: { passed: true, pending: true, at: new Date(), draftRevision: agent.draftRevision },
    });
    const reviewer = await withRoles(app, 'rv-pending@example.com', ['USER', 'REVIEWER']);
    const res = await reviewer
      .post(`/api/v1/admin/agents/${agent.id}/approve`)
      .send({ draftRevision: agent.draftRevision, reviewRound: 1, note: '审核通过同意' });
    expect(res.status).toBe(409);
    expect(await prismaOf(app).agentVersion.count({ where: { agentId: agent.id } })).toBe(0);
  });

  it('审核通过 → PUBLISHED 且生成版本 1（Endpoint、能力 Schema、快照），写审计', async () => {
    const dev = await developer(app, 'a1@example.com');
    const agent = await submitted(dev);
    const reviewer = await withRoles(app, 'rv@example.com', ['USER', 'REVIEWER']);
    const queue = await reviewer.agent.get('/api/v1/admin/agents/review-queue');
    expect(queue.body.items.map((a: { id: string }) => a.id)).toEqual([agent.id]);
    expect(queue.body.nextCursor).toBeNull();
    const ok = await reviewer
      .post(`/api/v1/admin/agents/${agent.id}/approve`)
      .send({ draftRevision: agent.draftRevision, reviewRound: 1, note: '审核通过同意' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toEqual({ version: 1 });

    const detail = (await dev.agent.get(`/api/v1/developer/agents/${agent.id}`)).body;
    expect(detail).toMatchObject({
      status: 'PUBLISHED',
      draftStatus: 'CLEAN',
      currentVersion: 1,
      visibility: 'public',
      reviewNote: '审核通过同意',
    });
    expect(detail.versions[0]).toMatchObject({
      version: 1,
      status: 'ACTIVE',
      executionMode: 'async',
    });
    const prisma = prismaOf(app);
    const v = await prisma.agentVersion.findFirstOrThrow({
      where: { agentId: agent.id },
      include: { endpoint: true, capabilities: true, pricing: true },
    });
    expect(v).toMatchObject({ priceMode: 'fixed', priceCredits: 100 });
    // 11：价格版本随版本冻结
    expect(v.pricing).toMatchObject({ agentId: agent.id, version: 1, mode: 'FIXED', credits: 100 });
    expect(v.endpoint).toMatchObject({
      host: 'agent.example.com',
      statusUrlTemplate: COMPLETE_DRAFT.statusUrlTemplate,
    });
    expect(v.capabilities.map((c) => c.capabilityId)).toEqual(['image.generate']);
    expect(
      await prisma.auditLog.count({ where: { action: 'agent.approve', resourceId: agent.id } }),
    ).toBe(1);

    const exec = await registry.resolveExecutableVersion(prisma, agent.id);
    expect(exec.ok).toBe(true);
  });

  it('驳回 → REJECTED，意见对开发者可见；修改后回到 DRAFT 并可再次提交', async () => {
    const dev = await developer(app, 'r1@example.com');
    const agent = await submitted(dev);
    const admin = await withRoles(app, 'adm@example.com', ['USER', 'ADMIN']);
    const url = `/api/v1/admin/agents/${agent.id}`;
    expect(
      (
        await admin
          .post(`${url}/reject`)
          .send({ draftRevision: agent.draftRevision, reviewRound: 1 })
      ).status,
    ).toBe(400);
    expect(
      (
        await admin
          .post(`${url}/reject`)
          .send({ draftRevision: agent.draftRevision, reviewRound: 1, note: '描述不清楚' })
      ).status,
    ).toBe(204);
    const devUrl = `/api/v1/developer/agents/${agent.id}`;
    const detail = (await dev.agent.get(devUrl)).body;
    expect(detail).toMatchObject({
      status: 'REJECTED',
      draftStatus: 'REJECTED',
      reviewNote: '描述不清楚',
    });
    const edited = await dev
      .patch(devUrl)
      .send({ draftRevision: 1, draft: { description: '更清楚的描述' } });
    expect(edited.body).toMatchObject({
      status: 'DRAFT',
      draftStatus: 'EDITING',
      draftRevision: 2,
    });
    expect((await dev.post(`${devUrl}/publish`).send({ draftRevision: 2 })).body.status).toBe(
      'IN_REVIEW',
    );
  });

  it('审核权限：普通开发者、运维 403；审核员不能审核自己的服务；旧版本号的审核 409', async () => {
    const dev = await developer(app, 'perm@example.com');
    const agent = await submitted(dev);
    const url = `/api/v1/admin/agents/${agent.id}/approve`;
    expect(
      (await dev.post(url).send({ draftRevision: 1, reviewRound: 1, note: '审核通过同意' })).status,
    ).toBe(403);
    const op = await withRoles(app, 'op@example.com', ['USER', 'OPERATOR']);
    expect(
      (await op.post(url).send({ draftRevision: 1, reviewRound: 1, note: '审核通过同意' })).status,
    ).toBe(403);

    const rvDev = await developer(app, 'rvdev@example.com');
    await prismaOf(app).user.update({
      where: { id: rvDev.userId },
      data: { roles: ['USER', 'DEVELOPER', 'REVIEWER'] },
    });
    const own = await submitted(rvDev, { ...COMPLETE_DRAFT, name: '审核员自己的' });
    expect(
      (
        await rvDev
          .post(`/api/v1/admin/agents/${own.id}/approve`)
          .send({ draftRevision: 1, reviewRound: 1, note: '审核通过同意' })
      ).status,
    ).toBe(403);

    const reviewer = await withRoles(app, 'rv2@example.com', ['USER', 'REVIEWER']);
    expect(
      (await reviewer.post(url).send({ draftRevision: 99, reviewRound: 1, note: '审核通过同意' }))
        .status,
    ).toBe(409);
    expect(
      (await reviewer.post(url).send({ draftRevision: 1, reviewRound: 2, note: '审核通过同意' }))
        .status,
    ).toBe(409);
    expect((await reviewer.post(url).send({ draftRevision: 1 })).status).toBe(400);
  });

  it('并发审核只有一个生效：任一方获胜都与最终状态、版本数、审计一致', async () => {
    const dev = await developer(app, 'cc@example.com');
    const agent = await submitted(dev);
    const r1 = await withRoles(app, 'c1@example.com', ['USER', 'REVIEWER']);
    const r2 = await withRoles(app, 'c2@example.com', ['USER', 'REVIEWER']);
    const seen = { draftRevision: 1, reviewRound: 1 };
    const [approve, reject] = await Promise.all([
      r1.post(`/api/v1/admin/agents/${agent.id}/approve`).send({ ...seen, note: '审核通过同意' }),
      r2.post(`/api/v1/admin/agents/${agent.id}/reject`).send({ ...seen, note: '描述不符合要求' }),
    ]);
    const prisma = prismaOf(app);
    const row = await prisma.agent.findUniqueOrThrow({ where: { id: agent.id } });
    const versions = await prisma.agentVersion.count({ where: { agentId: agent.id } });
    const audits = await prisma.auditLog.findMany({
      where: { resourceId: agent.id, action: { in: ['agent.approve', 'agent.reject'] } },
    });
    if (approve.status === 200) {
      expect(reject.status).toBe(409);
      expect([row.status, row.draftStatus, versions]).toEqual(['PUBLISHED', 'CLEAN', 1]);
      expect(audits.map((a) => a.action)).toEqual(['agent.approve']);
    } else {
      expect([approve.status, reject.status]).toEqual([409, 204]);
      expect([row.status, row.draftStatus, versions]).toEqual(['REJECTED', 'REJECTED', 0]);
      expect(audits.map((a) => a.action)).toEqual(['agent.reject']);
    }
  });

  it('CR 回归：驳回后原样重新提交产生新轮次，旧轮次的批准请求 409', async () => {
    const dev = await developer(app, 'round@example.com');
    const agent = await submitted(dev);
    const r1 = await withRoles(app, 'rd1@example.com', ['USER', 'REVIEWER']);
    const r2 = await withRoles(app, 'rd2@example.com', ['USER', 'REVIEWER']);
    const adminUrl = `/api/v1/admin/agents/${agent.id}`;
    expect(
      (
        await r1
          .post(`${adminUrl}/reject`)
          .send({ draftRevision: 1, reviewRound: 1, note: '需要再看一下' })
      ).status,
    ).toBe(204);
    const again = await dev
      .post(`/api/v1/developer/agents/${agent.id}/publish`)
      .send({ draftRevision: 1 });
    expect(again.body).toMatchObject({
      draftStatus: 'IN_REVIEW',
      reviewRound: 2,
      draftRevision: 1,
    });
    // r2 页面停留在第 1 轮
    expect(
      (
        await r2
          .post(`${adminUrl}/approve`)
          .send({ draftRevision: 1, reviewRound: 1, note: '审核通过同意' })
      ).status,
    ).toBe(409);
    const queue = (await r2.agent.get('/api/v1/admin/agents/review-queue')).body.items;
    expect(queue[0]).toMatchObject({ id: agent.id, draftRevision: 1, reviewRound: 2 });
    expect(
      (
        await r2
          .post(`${adminUrl}/approve`)
          .send({ draftRevision: 1, reviewRound: 2, note: '审核通过同意' })
      ).status,
    ).toBe(200);
  });

  it('CR 回归：审核队列排除禁用服务（解除后回到队列），支持游标分页', async () => {
    const devA = await developer(app, 'qa@example.com');
    const devB = await developer(app, 'qb@example.com');
    const devC = await developer(app, 'qc@example.com');
    const a = await submitted(devA);
    const b = await submitted(devB, { ...COMPLETE_DRAFT, name: 'B' });
    const c = await submitted(devC, { ...COMPLETE_DRAFT, name: 'C' });
    const admin = await withRoles(app, 'qadm@example.com', ['USER', 'ADMIN']);
    expect(
      (await admin.post(`/api/v1/admin/agents/${a.id}/disable`).send({ reason: '存在安全风险' }))
        .status,
    ).toBe(204);
    const ids = (body: { items: { id: string }[] }) => body.items.map((i) => i.id);
    const q = '/api/v1/admin/agents/review-queue';
    const p1 = (await admin.agent.get(`${q}?limit=1`)).body;
    expect(ids(p1)).toEqual([b.id]);
    expect(p1.nextCursor).toBe(b.id);
    const p2 = (await admin.agent.get(`${q}?limit=1&cursor=${p1.nextCursor}`)).body;
    expect([ids(p2), p2.nextCursor]).toEqual([[c.id], null]);
    expect((await admin.agent.get(`${q}?limit=0`)).status).toBe(400);
    await admin.post(`/api/v1/admin/agents/${a.id}/enable`).send({ reason: '恢复上架测试' });
    expect(ids((await admin.agent.get(q)).body)).toEqual([a.id, b.id, c.id]);
  });

  it('CR 回归：版本冻结的凭据引用来自 08 端口；端口在审核时返回空则不能发布', async () => {
    const dev = await developer(app, 'cred@example.com');
    const agent = await submitted(dev);
    const reviewer = await withRoles(app, 'rvc@example.com', ['USER', 'REVIEWER']);
    const url = `/api/v1/admin/agents/${agent.id}/approve`;
    const ports = app.get(PublishPrerequisites);
    vi.spyOn(ports, 'credentialRef').mockResolvedValueOnce(null);
    expect(
      (await reviewer.post(url).send({ draftRevision: 1, reviewRound: 1, note: '审核通过同意' }))
        .status,
    ).toBe(409);
    expect(
      (await reviewer.post(url).send({ draftRevision: 1, reviewRound: 1, note: '审核通过同意' }))
        .status,
    ).toBe(200);
    const v = await prismaOf(app).agentVersion.findFirstOrThrow({ where: { agentId: agent.id } });
    const credential = await prismaOf(app).agentCredential.findUniqueOrThrow({
      where: { agentId: agent.id },
    });
    expect(v.credentialRef).toBe(credential.id);
    expect(v.snapshot).not.toHaveProperty('credentialRef');
  });

  it('CR 回归：PATCH 读取后首次审核通过，PATCH 返回 409，状态保持 PUBLISHED', async () => {
    const dev = await developer(app, 'race@example.com');
    const agent = await submitted(dev);
    const reviewer = await withRoles(app, 'rvr@example.com', ['USER', 'REVIEWER']);
    const service = app.get(RegistryService);
    const target = service as unknown as { validatePartial: (d: unknown) => Promise<unknown> };
    const original = target.validatePartial.bind(service);
    // PATCH 已读取（IN_REVIEW、尚无当前版本）后、条件更新前，审核通过
    vi.spyOn(target, 'validatePartial').mockImplementationOnce(async (d) => {
      const res = await reviewer
        .post(`/api/v1/admin/agents/${agent.id}/approve`)
        .send({ draftRevision: 1, reviewRound: 1, note: '审核通过同意' });
      expect(res.status).toBe(200);
      return original(d);
    });
    const res = await dev
      .patch(`/api/v1/developer/agents/${agent.id}`)
      .send({ draftRevision: 1, draft: { description: '审核中改一下' } });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('服务已发布新版本，请刷新后重试');
    const row = await prismaOf(app).agent.findUniqueOrThrow({ where: { id: agent.id } });
    expect([row.status, row.draftStatus]).toEqual(['PUBLISHED', 'CLEAN']);
    expect((await registry.resolveExecutableVersion(prismaOf(app), agent.id)).ok).toBe(true);
  });

  it('CR 回归：携带未来版本号的 PATCH 在读取与写入之间被他人抢先保存，不能覆盖对方修改', async () => {
    const dev = await developer(app, 'lost@example.com');
    const { body } = await createDraft(dev);
    const url = `/api/v1/developer/agents/${body.id}`;
    // 读取时版本为 1、客户端却声称 2：直接 409
    expect(
      (await dev.patch(url).send({ draftRevision: 2, draft: { description: 'A' } })).status,
    ).toBe(409);
    const service = app.get(RegistryService);
    type Load = (u: unknown, id: string) => Promise<unknown>;
    const target = service as unknown as { loadOwned: Load };
    const original = target.loadOwned.bind(service);
    const spy = vi.spyOn(target, 'loadOwned');
    // 请求 A（声称版本 2）读取到版本 1 后，请求 B 以版本 1 保存成功（→ 2），A 再继续
    spy.mockImplementationOnce(async (u, id) => {
      const stale = await original(u, id);
      spy.mockImplementation(original);
      const b = await dev.patch(url).send({ draftRevision: 1, draft: { name: 'B 的名称' } });
      expect(b.status).toBe(200);
      return stale;
    });
    const a = await dev.patch(url).send({ draftRevision: 2, draft: { description: 'A 的描述' } });
    expect(a.status).toBe(409);
    const detail = (await dev.agent.get(url)).body;
    expect(detail).toMatchObject({ name: 'B 的名称', draftRevision: 2 });
    expect(detail.draft.description).toBe(COMPLETE_DRAFT.description);
  });

  it('已发布后修改进入新版本草稿：版本 1 不变；换主机需新主机已验证、验证超期需重验，同主机改路径不需重验；发布版本 2 后版本 1 为 SUPERSEDED', async () => {
    const dev = await developer(app, 'v2@example.com');
    const agent = await submitted(dev);
    const reviewer = await withRoles(app, 'rv3@example.com', ['USER', 'REVIEWER']);
    await reviewer
      .post(`/api/v1/admin/agents/${agent.id}/approve`)
      .send({ draftRevision: 1, reviewRound: 1, note: '审核通过同意' });
    const prisma = prismaOf(app);
    const v1 = await prisma.agentVersion.findFirstOrThrow({
      where: { agentId: agent.id, version: 1 },
    });

    const url = `/api/v1/developer/agents/${agent.id}`;
    // 换到另一个主机：该开发者未验证过新主机 → 不能提交；验证过但已超期 → 提示重新验证
    vi.restoreAllMocks();
    stubPrerequisites(app, {
      ownership: (host) => (host === 'agent.example.com' ? 'VERIFIED' : 'NONE'),
    });
    const moved = await dev.patch(url).send({
      draftRevision: 1,
      draft: {
        executeUrl: 'https://other.example.com/agents/image/tasks',
        healthUrl: 'https://other.example.com/health',
        statusUrlTemplate: 'https://other.example.com/agents/image/tasks/{externalTaskId}',
      },
    });
    expect(moved.body).toMatchObject({
      status: 'PUBLISHED',
      draftStatus: 'EDITING',
      currentVersion: 1,
    });
    expect(codes((await dev.post(`${url}/publish`).send({ draftRevision: 2 })).body)).toEqual([
      'OWNERSHIP_NOT_VERIFIED',
    ]);
    vi.restoreAllMocks();
    stubPrerequisites(app, { ownership: 'EXPIRED' });
    expect(codes((await dev.post(`${url}/publish`).send({ draftRevision: 2 })).body)).toEqual([
      'OWNERSHIP_EXPIRED',
    ]);

    // 回到已验证的主机，只改路径与协议无关字段：按主机判定，不要求重新验证（2026-12-20 决定）
    vi.restoreAllMocks();
    stubPrerequisites(app, {
      ownership: (host) => (host === 'agent.example.com' ? 'VERIFIED' : 'NONE'),
    });
    const edited = await dev.patch(url).send({
      draftRevision: 2,
      draft: {
        executeUrl: 'https://agent.example.com/v2/agents/image/tasks',
        healthUrl: COMPLETE_DRAFT.healthUrl,
        statusUrlTemplate: COMPLETE_DRAFT.statusUrlTemplate,
        description: '第二版',
      },
    });
    expect(edited.body).toMatchObject({
      status: 'PUBLISHED',
      draftStatus: 'EDITING',
      currentVersion: 1,
    });
    // 当前版本仍可执行且内容未变
    const exec = await registry.resolveExecutableVersion(prisma, agent.id);
    expect(exec.ok && exec.value.version.endpoint?.executeUrl).toBe(COMPLETE_DRAFT.executeUrl);
    expect((await dev.post(`${url}/publish`).send({ draftRevision: 3 })).body).toMatchObject({
      status: 'PUBLISHED',
      draftStatus: 'IN_REVIEW',
    });
    await reviewer
      .post(`/api/v1/admin/agents/${agent.id}/approve`)
      .send({ draftRevision: 3, reviewRound: 2, note: '审核通过同意' });
    const versions = await prisma.agentVersion.findMany({
      where: { agentId: agent.id },
      orderBy: { version: 'asc' },
      include: { endpoint: true },
    });
    expect(versions.map((v) => [v.version, v.status])).toEqual([
      [1, 'SUPERSEDED'],
      [2, 'ACTIVE'],
    ]);
    expect(versions[0]!.snapshot).toEqual(v1.snapshot);
    expect(versions[0]!.endpoint?.executeUrl).toBe(COMPLETE_DRAFT.executeUrl);
    expect(versions[1]!.endpoint?.executeUrl).toBe(
      'https://agent.example.com/v2/agents/image/tasks',
    );
    // 锁定版本 1 的历史调用仍可解析到版本 1
    const locked = await registry.resolveExecutableVersion(prisma, agent.id, { version: 1 });
    expect(locked.ok && locked.value.version.version).toBe(1);
    await dev.patch(url).send({ draftRevision: 3, draft: { description: '第三版描述' } });
    expect((await dev.post(`${url}/publish`).send({ draftRevision: 4 })).status).toBe(200);
  });
});

describe('07 REQ-005 暂停、恢复与禁用', () => {
  async function published(email: string) {
    const dev = await developer(app, email);
    const agent = await submitted(dev);
    const reviewer = await withRoles(app, `rv-${email}`, ['USER', 'REVIEWER']);
    await reviewer
      .post(`/api/v1/admin/agents/${agent.id}/approve`)
      .send({ draftRevision: 1, reviewRound: 1, note: '审核通过同意' });
    return { dev, id: agent.id };
  }

  it('暂停后可执行判定失败，恢复后回到 PUBLISHED；非法转换 409', async () => {
    const { dev, id } = await published('pause@example.com');
    const url = `/api/v1/developer/agents/${id}`;
    expect((await dev.post(`${url}/resume`)).status).toBe(409);
    expect((await dev.post(`${url}/pause`)).body.status).toBe('PAUSED');
    const r = await registry.resolveExecutableVersion(prismaOf(app), id);
    expect(!r.ok && r.reason).toBe('PAUSED');
    expect((await dev.post(`${url}/pause`)).status).toBe(409);
    expect((await dev.post(`${url}/resume`)).body.status).toBe('PUBLISHED');
    // 未发布的草稿不能暂停
    const draft = (await createDraft(dev)).body;
    expect((await dev.post(`/api/v1/developer/agents/${draft.id}/pause`)).status).toBe(409);
  });

  it('管理员禁用：可执行判定 DISABLED，开发者不能修改、恢复或提交；只有管理员可解除并恢复原状态', async () => {
    const { dev, id } = await published('disable@example.com');
    await dev.post(`/api/v1/developer/agents/${id}/pause`);
    const reviewer = await withRoles(app, 'rv-dis@example.com', ['USER', 'REVIEWER']);
    const admin = await withRoles(app, 'adm-dis@example.com', ['USER', 'ADMIN']);
    const adminUrl = `/api/v1/admin/agents/${id}`;
    expect(
      (await reviewer.post(`${adminUrl}/disable`).send({ reason: '存在安全风险' })).status,
    ).toBe(403);
    expect((await admin.post(`${adminUrl}/disable`).send({ reason: '涉嫌违规内容' })).status).toBe(
      204,
    );

    const r = await registry.resolveExecutableVersion(prismaOf(app), id);
    expect(!r.ok && r.reason).toBe('DISABLED');
    const url = `/api/v1/developer/agents/${id}`;
    const detail = (await dev.agent.get(url)).body;
    expect(detail).toMatchObject({ status: 'DISABLED', disabledReason: '涉嫌违规内容' });
    expect((await dev.post(`${url}/resume`)).status).toBe(409);
    expect((await dev.patch(url).send({ draftRevision: 1, draft: { name: 'x' } })).status).toBe(
      409,
    );
    expect((await admin.post(`${adminUrl}/disable`).send({ reason: '再次禁用测试' })).status).toBe(
      409,
    );

    expect((await reviewer.post(`${adminUrl}/enable`)).status).toBe(403);
    expect((await admin.post(`${adminUrl}/enable`).send({ reason: '短' })).status).toBe(400);
    expect((await admin.post(`${adminUrl}/enable`).send({ reason: '复核后解除禁用' })).status).toBe(
      204,
    );
    expect((await dev.agent.get(url)).body).toMatchObject({
      status: 'PAUSED',
      disabledReason: null,
    });
    expect(
      (
        await prismaOf(app).auditLog.findMany({
          where: { resourceId: id },
          orderBy: { createdAt: 'asc' },
        })
      )
        .map((a) => a.action)
        .filter((a) => a.startsWith('agent.') && ['agent.disable', 'agent.enable'].includes(a)),
    ).toEqual(['agent.disable', 'agent.enable']);
  });
});
