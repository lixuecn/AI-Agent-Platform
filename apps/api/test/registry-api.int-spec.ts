import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, prismaOf, registerUser, resetState } from './helpers.js';
import { COMPLETE_DRAFT, createDraft, developer, seedCapabilities } from './registry-helpers.js';

let app: INestApplication;
beforeAll(async () => ({ app } = await createTestApp()));
afterAll(() => app.close());
beforeEach(async () => {
  await resetState(app);
  await seedCapabilities(app);
});

const fieldPaths = (body: { details?: { path: string }[] }) =>
  (body.details ?? []).map((d) => d.path).sort();

describe('07 REQ-001 能力字典', () => {
  it('列出启用的能力；声明未知或停用能力的草稿保存失败并返回字段错误', async () => {
    const dev = await developer(app, 'cap@example.com');
    const caps = await dev.agent.get('/api/v1/capabilities');
    expect(caps.body.map((c: { id: string }) => c.id)).toContain('image.generate');

    await prismaOf(app).capability.update({
      where: { id: 'text.review' },
      data: { enabled: false },
    });
    expect(
      (await dev.agent.get('/api/v1/capabilities')).body.map((c: { id: string }) => c.id),
    ).not.toContain('text.review');
    for (const ids of [['text.review'], ['no.such']]) {
      const res = await createDraft(dev, { ...COMPLETE_DRAFT, capabilityIds: ids });
      expect(res.status).toBe(400);
      expect(fieldPaths(res.body)).toEqual(['capabilityIds']);
    }
  });
});

describe('07 REQ-002 草稿注册', () => {
  it('开发者创建草稿：默认值、状态 DRAFT、列表可见；只填名称也能保存', async () => {
    const dev = await developer(app, 'd1@example.com');
    const res = await createDraft(dev);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      name: '图片 Agent',
      status: 'DRAFT',
      draftStatus: 'EDITING',
      draftRevision: 1,
      currentVersion: null,
      health: 'UNKNOWN',
      versions: [],
    });
    expect(res.body.draft).toMatchObject({
      authType: 'bearer',
      autoAccept: true,
      type: 'external',
    });
    const minimal = await createDraft(dev, { name: '只有名称' });
    expect(minimal.status).toBe(201);
    expect(minimal.body.draft.protocolVersion).toBe('marketplace-http-v1');
    const list = await dev.agent.get('/api/v1/developer/agents');
    expect(list.body.map((a: { name: string }) => a.name).sort()).toEqual([
      '只有名称',
      '图片 Agent',
    ]);
    expect(await prismaOf(app).auditLog.count({ where: { action: 'agent.create' } })).toBe(2);
  });

  it('非开发者 403；开发者身份被撤销 403；未登录 401', async () => {
    const user = await registerUser(app, 'plain@example.com');
    expect((await createDraft(user)).status).toBe(403);
    expect((await user.agent.get('/api/v1/developer/agents')).status).toBe(403);
    const dev = await developer(app, 'revoked@example.com');
    await prismaOf(app).developerProfile.update({
      where: { userId: dev.userId },
      data: { status: 'REVOKED' },
    });
    expect((await createDraft(dev)).status).toBe(403);
  });

  it('他人 Agent 的读取、修改、提交、暂停一律 404', async () => {
    const a = await developer(app, 'owner@example.com');
    const b = await developer(app, 'other@example.com');
    const { body } = await createDraft(a);
    const url = `/api/v1/developer/agents/${body.id}`;
    expect((await b.agent.get(url)).status).toBe(404);
    expect((await b.patch(url).send({ draftRevision: 1, draft: { name: 'x' } })).status).toBe(404);
    expect((await b.post(`${url}/publish`).send({ draftRevision: 1 })).status).toBe(404);
    expect((await b.post(`${url}/pause`)).status).toBe(404);
    expect((await b.agent.get('/api/v1/developer/agents')).body).toEqual([]);
  });

  it('拒绝远程 $ref、http 地址、带凭据的 URL、非法状态模板，并返回字段路径', async () => {
    const dev = await developer(app, 'bad@example.com');
    const res = await createDraft(dev, {
      ...COMPLETE_DRAFT,
      inputSchema: {
        type: 'object',
        properties: { a: { $ref: 'https://evil.example.com/x.json' } },
      },
      executeUrl: 'http://agent.example.com/run',
      healthUrl: 'https://agent.example.com/health?token=abc',
      statusUrlTemplate: 'https://agent.example.com/tasks/{id}',
    });
    expect(res.status).toBe(400);
    expect(fieldPaths(res.body)).toEqual([
      'executeUrl',
      'healthUrl',
      'inputSchema.properties.a.$ref',
      'statusUrlTemplate',
    ]);
    // 未知字段与固定字段被改写同样拒绝
    expect((await createDraft(dev, { name: 'x', authType: 'none' })).status).toBe(400);
    expect((await createDraft(dev, { name: 'x', extra: 1 })).status).toBe(400);
  });

  it('两个 Agent 可共用同一主机的不同 Endpoint', async () => {
    const dev = await developer(app, 'shared@example.com');
    const a = await createDraft(dev);
    const b = await createDraft(dev, {
      ...COMPLETE_DRAFT,
      name: '文案 Agent',
      executionMode: 'sync',
      statusUrlTemplate: undefined,
      timeoutSeconds: 60,
      capabilityIds: ['text.copywrite'],
      executeUrl: 'https://agent.example.com/agents/copywriter/tasks',
    });
    expect([a.status, b.status]).toEqual([201, 201]);
  });

  it('修改草稿：按 draftRevision 条件更新，旧版本号 409；null 清空可选字段', async () => {
    const dev = await developer(app, 'edit@example.com');
    const { body } = await createDraft(dev, { ...COMPLETE_DRAFT, authorBio: '旧简介' });
    const url = `/api/v1/developer/agents/${body.id}`;
    const ok = await dev
      .patch(url)
      .send({ draftRevision: 1, draft: { name: '新名字', authorBio: null } });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ name: '新名字', draftRevision: 2 });
    expect(ok.body.draft.authorBio).toBeUndefined();
    const stale = await dev.patch(url).send({ draftRevision: 1, draft: { name: '旧页面' } });
    expect(stale.status).toBe(409);
    expect((await dev.agent.get(url)).body.name).toBe('新名字');
    // 校验失败不改变数据
    const bad = await dev.patch(url).send({ draftRevision: 2, draft: { maxConcurrency: 99 } });
    expect(bad.status).toBe(400);
    expect((await dev.agent.get(url)).body.draftRevision).toBe(2);
  });

  it('本地测试模式开关只在显式配置时允许 http 地址', async () => {
    const { app: insecure } = await createTestApp({ AGENT_ALLOW_INSECURE_ENDPOINTS: 'true' });
    try {
      await seedCapabilities(insecure);
      const dev = await developer(insecure, 'local@example.com');
      const res = await createDraft(dev, {
        ...COMPLETE_DRAFT,
        executeUrl: 'http://localhost:3005/agents/image/tasks',
        healthUrl: 'http://localhost:3005/health',
        statusUrlTemplate: 'http://localhost:3005/agents/image/tasks/{externalTaskId}',
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    } finally {
      await insecure.close();
    }
  });
});

describe('07 长任务支持：异步超时上限可配置', () => {
  it('默认上限 3600 秒：/limits 返回配置值；超过上限的草稿被拒，3600 可保存；同步仍不超过 120', async () => {
    const dev = await developer(app, 'limits@example.com');
    const limits = await dev.agent.get('/api/v1/developer/agents/limits');
    expect(limits.status).toBe(200);
    expect(limits.body).toEqual({ syncTimeoutMaxSeconds: 120, asyncTimeoutMaxSeconds: 3600 });

    const over = await createDraft(dev, { ...COMPLETE_DRAFT, timeoutSeconds: 3601 });
    expect(over.status).toBe(400);
    expect(fieldPaths(over.body)).toEqual(['timeoutSeconds']);
    const ok = await createDraft(dev, { ...COMPLETE_DRAFT, timeoutSeconds: 3600 });
    expect(ok.status).toBe(201);
    // 原来 600 秒的上限已放宽
    expect((await createDraft(dev, { ...COMPLETE_DRAFT, timeoutSeconds: 1800 })).status).toBe(201);

    const { statusUrlTemplate: _omit, ...syncDraft } = COMPLETE_DRAFT as Record<string, unknown>;
    const sync = await createDraft(dev, {
      ...syncDraft,
      executionMode: 'sync',
      timeoutSeconds: 121,
    });
    expect(sync.status).toBe(400);
    expect(fieldPaths(sync.body)).toEqual(['timeoutSeconds']);
  });

  it('非开发者访问 /limits 403', async () => {
    const user = await registerUser(app, 'limits-user@example.com');
    expect((await user.agent.get('/api/v1/developer/agents/limits')).status).toBe(403);
  });
});

describe('07 长任务支持：部署配置放宽到 24 小时', () => {
  let wide: INestApplication;
  beforeAll(
    async () => ({ app: wide } = await createTestApp({ AGENT_ASYNC_TIMEOUT_MAX_SECONDS: '86400' })),
  );
  afterAll(() => wide.close());

  it('配置 86400 时 /limits 返回 86400，24 小时可保存，超过仍被拒', async () => {
    await resetState(wide);
    await seedCapabilities(wide);
    const dev = await developer(wide, 'wide@example.com');
    expect((await dev.agent.get('/api/v1/developer/agents/limits')).body).toEqual({
      syncTimeoutMaxSeconds: 120,
      asyncTimeoutMaxSeconds: 86400,
    });
    expect((await createDraft(dev, { ...COMPLETE_DRAFT, timeoutSeconds: 86400 })).status).toBe(201);
    expect((await createDraft(dev, { ...COMPLETE_DRAFT, timeoutSeconds: 86401 })).status).toBe(400);
  });
});
