import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CSRF_HEADER } from '@agent-studio/contracts';
import { CredentialsService } from '../src/credentials/credentials.service.js';
import { PublishPrerequisites } from '../src/registry/publish.ports.js';
import { type Client, createTestApp, prismaOf, resetState } from './helpers.js';
import { COMPLETE_DRAFT, createDraft, developer, seedCapabilities } from './registry-helpers.js';

const SECRET = 'svc-token-PLAINTEXT-must-never-leak-7788';

let app: INestApplication;
beforeAll(async () => {
  // trace 级别输出全部请求日志，用于检查应用日志中没有明文
  ({ app } = await createTestApp({
    CREDENTIALS_MASTER_KEY: randomBytes(32).toString('base64'),
    LOG_LEVEL: 'trace',
  }));
});
afterAll(() => app.close());
beforeEach(async () => {
  await resetState(app);
  await seedCapabilities(app);
});

const HOST = 'agent.example.com';

/** 撤销：未指定修订号时先读取凭据视图（与前端一致）。 */
async function del(c: Client, url: string, rev?: number) {
  const r = rev ?? ((await c.agent.get(url)).body as { revision?: number } | null)?.revision ?? 0;
  return c.agent.delete(`${url}?expectedRevision=${r}`).set(CSRF_HEADER, c.csrf);
}

/** 先读取凭据视图拿到修订号，再写入（与前端一致）。 */
async function put(dev: Client, url: string, secret: string, host = HOST) {
  const view = await dev.agent.get(`${url}/credentials`);
  const expectedRevision = (view.body as { revision?: number } | null)?.revision ?? 0;
  return dev
    .post(`${url}/credentials`)
    .send({ authType: 'bearer', secret, expectedRevision, expectedHost: host });
}

async function agentOf(dev: Client) {
  const { body } = await createDraft(dev, COMPLETE_DRAFT);
  return { id: body.id as string, url: `/api/v1/developer/agents/${body.id as string}` };
}

/** 捕获期间写入标准输出（pino 经 fs.write/writeSync 写 fd 1）与 process.stdout 的全部内容。 */
async function captureOutput<T>(fn: () => Promise<T>): Promise<{ result: T; output: string }> {
  const chunks: string[] = [];
  const grab = (data: unknown) =>
    chunks.push(Buffer.isBuffer(data) ? data.toString() : String(data));
  const spies = [
    vi.spyOn(fs, 'writeSync').mockImplementation(((_fd: number, data: unknown) => {
      grab(data);
      return typeof data === 'string' ? Buffer.byteLength(data) : (data as Buffer).length;
    }) as never),
    vi.spyOn(fs, 'write').mockImplementation(((_fd: number, data: unknown, ...rest: unknown[]) => {
      grab(data);
      const cb = rest.find((r) => typeof r === 'function') as
        ((e: null, n: number) => void) | undefined;
      cb?.(null, typeof data === 'string' ? Buffer.byteLength(data) : (data as Buffer).length);
    }) as never),
    vi.spyOn(process.stdout, 'write').mockImplementation(((data: unknown) => {
      grab(data);
      return true;
    }) as never),
  ];
  try {
    const result = await fn();
    await new Promise((r) => setTimeout(r, 50));
    return { result, output: chunks.join('') };
  } finally {
    for (const s of spies) s.mockRestore();
  }
}

describe('08 REQ-002 凭据写入', () => {
  it('写入只返回引用与掩码；响应、审计日志、应用日志中都没有明文', async () => {
    const dev = await developer(app, 'cred@example.com');
    const { url } = await agentOf(dev);
    const { result: res, output } = await captureOutput(() =>
      dev
        .post(`${url}/credentials`)
        .send({ authType: 'bearer', secret: SECRET, expectedRevision: 0, expectedHost: HOST }),
    );
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      credentialRef: expect.any(String),
      authType: 'bearer',
      status: 'ACTIVE',
      host: 'agent.example.com',
      revision: 1,
      maskedTail: '7788',
      hostConfigured: true,
      updatedAt: expect.any(String),
    });
    expect(res.text).not.toContain(SECRET);
    // 确认确实捕获到了请求日志，再断言其中没有明文
    expect(output).toContain('/credentials');
    expect(output).not.toContain(SECRET);

    const view = await dev.agent.get(`${url}/credentials`);
    expect(view.body).toMatchObject({ status: 'ACTIVE', maskedTail: '7788' });
    expect(view.text).not.toContain(SECRET);
    expect((await dev.agent.get(url)).text).not.toContain(SECRET);

    const audits = await prismaOf(app).auditLog.findMany({
      where: { resourceType: 'agent_credential' },
    });
    expect(audits.map((a) => a.action)).toEqual(['agent_credential.create']);
    expect(JSON.stringify(audits)).not.toContain(SECRET);
  });

  it('提交前置条件读取真实凭据状态：写入后不再缺少凭据，撤销后又缺少', async () => {
    const dev = await developer(app, 'prereq@example.com');
    const { url } = await agentOf(dev);
    const codes = async () =>
      ((await dev.agent.get(url)).body.publishBlockers as { code: string }[]).map((b) => b.code);
    expect(await codes()).toContain('CREDENTIAL_MISSING');
    await put(dev, url, SECRET);
    expect(await codes()).not.toContain('CREDENTIAL_MISSING');

    const revoked = await del(dev, `${url}/credentials`);
    expect(revoked.status).toBe(204);
    expect((await dev.agent.get(`${url}/credentials`)).body).toMatchObject({
      status: 'REVOKED',
      maskedTail: null,
    });
    expect(await codes()).toContain('CREDENTIAL_MISSING');
    // 撤销后重新写入，credentialRef 不变
    const again = await put(dev, url, 'another-token-12345678');
    expect(again.body.status).toBe('ACTIVE');
    expect(await codes()).not.toContain('CREDENTIAL_MISSING');
    const actions = (
      await prismaOf(app).auditLog.findMany({
        where: { resourceType: 'agent_credential' },
        orderBy: { createdAt: 'asc' },
      })
    ).map((a) => a.action);
    expect(actions).toEqual([
      'agent_credential.create',
      'agent_credential.revoke',
      'agent_credential.replace',
    ]);
  });

  it('替换后 credentialRef 不变，网关只能解密出新值', async () => {
    const dev = await developer(app, 'replace@example.com');
    const { id, url } = await agentOf(dev);
    const first = (await put(dev, url, SECRET)).body;
    const second = (await put(dev, url, 'replacement-token-0000-abcd')).body;
    expect(second).toMatchObject({ credentialRef: first.credentialRef, maskedTail: 'abcd' });
    // 构造一个引用该凭据的版本，验证网关解密
    const prisma = prismaOf(app);
    const version = await prisma.$transaction((tx) =>
      tx.agentVersion.create({
        data: {
          agentId: id,
          version: 1,
          snapshot: {},
          protocolVersion: 'marketplace-http-v1',
          executionMode: 'sync',
          visibility: 'PUBLIC',
          priceMode: 'free',
          priceCredits: 0,
          limits: {},
          dataPolicy: 'task-input-only',
          credentialRef: first.credentialRef,
          endpoint: {
            create: {
              agentId: id,
              executeUrl: COMPLETE_DRAFT.executeUrl,
              healthUrl: COMPLETE_DRAFT.healthUrl,
              host: 'agent.example.com',
            },
          },
        },
      }),
    );
    const r = await app
      .get(CredentialsService)
      .resolveForInvocation(first.credentialRef, version.id);
    expect(r.secret.reveal()).toBe('replacement-token-0000-abcd');
    expect(JSON.stringify(r)).not.toContain('replacement-token');
  });

  it('修订号不一致返回 409：离线排队的旧写入不能覆盖之后的撤销', async () => {
    const dev = await developer(app, 'stale@example.com');
    const { url } = await agentOf(dev);
    expect((await put(dev, url, SECRET)).body.revision).toBe(1);
    // 另一个页面撤销（revision → 2）
    expect((await del(dev, `${url}/credentials`)).status).toBe(204);
    // 之前基于 revision 1 发出的替换请求晚到
    const stale = await dev.post(`${url}/credentials`).send({
      authType: 'bearer',
      secret: 'late-request-token-9999',
      expectedRevision: 1,
      expectedHost: HOST,
    });
    expect(stale.status).toBe(409);
    expect(stale.text).not.toContain('late-request-token');
    expect((await dev.agent.get(`${url}/credentials`)).body).toMatchObject({
      status: 'REVOKED',
      revision: 2,
      hostConfigured: false,
    });
    // 首次写入的修订号必须为 0
    const other = await agentOf(dev);
    expect(
      (
        await dev
          .post(`${other.url}/credentials`)
          .send({ authType: 'bearer', secret: SECRET, expectedRevision: 3, expectedHost: HOST })
      ).status,
    ).toBe(409);
  });

  it('撤销携带修订号：晚到的撤销不能销毁之后替换的新凭据；并发撤销只生效一次、只记一条审计', async () => {
    const dev = await developer(app, 'late-revoke@example.com');
    const { url } = await agentOf(dev);
    await put(dev, url, SECRET); // revision 1
    await put(dev, url, 'replaced-token-eeee-5555'); // revision 2
    const late = await del(dev, `${url}/credentials`, 1);
    expect(late.status).toBe(409);
    expect((await dev.agent.get(`${url}/credentials`)).body).toMatchObject({
      status: 'ACTIVE',
      maskedTail: '5555',
    });
    // 缺少修订号 400
    expect((await dev.agent.delete(`${url}/credentials`).set(CSRF_HEADER, dev.csrf)).status).toBe(
      400,
    );

    const results = await Promise.all([
      del(dev, `${url}/credentials`, 2),
      del(dev, `${url}/credentials`, 2),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([204, 409]);
    expect(
      await prismaOf(app).auditLog.count({ where: { action: 'agent_credential.revoke' } }),
    ).toBe(1);
  });

  it('凭据按主机绑定：执行地址换主机后视为未配置，需重新填写；换回原主机恢复可用', async () => {
    const dev = await developer(app, 'host@example.com');
    const { url } = await agentOf(dev);
    await put(dev, url, SECRET);
    const codes = async () =>
      ((await dev.agent.get(url)).body.publishBlockers as { code: string }[]).map((b) => b.code);
    const moveTo = async (host: string) => {
      const a = (await dev.agent.get(url)).body as { draftRevision: number };
      const res = await dev.patch(url).send({
        draftRevision: a.draftRevision,
        draft: {
          executeUrl: `https://${host}/agents/image/tasks`,
          healthUrl: `https://${host}/health`,
          statusUrlTemplate: `https://${host}/agents/image/tasks/{externalTaskId}`,
        },
      });
      expect(res.status).toBe(200);
    };
    await moveTo('new-host.example.com');
    expect((await dev.agent.get(`${url}/credentials`)).body).toMatchObject({
      status: 'ACTIVE',
      maskedTail: null,
      hostConfigured: false,
    });
    expect(await codes()).toContain('CREDENTIAL_MISSING');
    // 页面仍显示旧主机时提交（另一个页面刚换了主机）：409，不会把 Token 绑到新主机
    const stale = await put(dev, url, 'token-meant-for-old-host-22');
    expect(stale.status).toBe(409);
    expect(stale.text).not.toContain('token-meant-for-old-host');
    expect((await dev.agent.get(`${url}/credentials`)).body.hostConfigured).toBe(false);
    expect(
      (await put(dev, url, 'new-host-token-xxxx-1111', 'new-host.example.com')).body,
    ).toMatchObject({
      maskedTail: '1111',
      hostConfigured: true,
    });
    expect(await codes()).not.toContain('CREDENTIAL_MISSING');
    // 末尾点、大小写视为同一主机
    await moveTo('AGENT.example.com.');
    expect((await dev.agent.get(`${url}/credentials`)).body).toMatchObject({
      maskedTail: '7788',
      hostConfigured: true,
    });
  });

  it('发布复核在事务内锁定凭据：并发撤销等待发布事务结束', async () => {
    const dev = await developer(app, 'lock@example.com');
    const { id, url } = await agentOf(dev);
    await put(dev, url, SECRET);
    const ports = app.get(PublishPrerequisites);
    const prisma = prismaOf(app);
    let revokedAt = 0;
    let revoke: Promise<unknown> | undefined;
    const start = Date.now();
    await prisma.$transaction(async (tx) => {
      expect(await ports.credentialRef(id, 'agent.example.com', tx)).not.toBeNull();
      revoke = del(dev, `${url}/credentials`).then((r) => {
        revokedAt = Date.now() - start;
        return r;
      });
      await new Promise((r) => setTimeout(r, 400));
      expect(revokedAt).toBe(0);
    });
    expect(((await revoke) as { status: number }).status).toBe(204);
    expect(revokedAt).toBeGreaterThanOrEqual(400);
    expect(await ports.credentialRef(id, 'agent.example.com')).toBeNull();
  });

  it('参数与权限：长度、空格、未知字段（含模型密钥字段）400；他人的服务 404；未配置时 GET 为空', async () => {
    const dev = await developer(app, 'bad@example.com');
    const { url } = await agentOf(dev);
    expect((await dev.agent.get(`${url}/credentials`)).text).toBe('');
    const bad = [
      { authType: 'bearer', secret: 'short', expectedRevision: 0, expectedHost: HOST },
      {
        authType: 'bearer',
        secret: 'has space inside 12345',
        expectedRevision: 0,
        expectedHost: HOST,
      },
      { authType: 'bearer', secret: 'x'.repeat(4097), expectedRevision: 0, expectedHost: HOST },
      { authType: 'basic', secret: SECRET, expectedRevision: 0, expectedHost: HOST },
      {
        authType: 'bearer',
        secret: SECRET,
        expectedRevision: 0,
        expectedHost: HOST,
        modelApiKey: 'sk-model',
      },
      { authType: 'bearer', secret: SECRET, expectedHost: HOST },
      { authType: 'bearer', secret: SECRET, expectedRevision: 0 },
      { authType: 'bearer', secret: SECRET, expectedRevision: -1, expectedHost: HOST },
    ];
    for (const body of bad) {
      const res = await dev.post(`${url}/credentials`).send(body);
      expect(res.status, JSON.stringify(body).slice(0, 40)).toBe(400);
      expect(res.text).not.toContain(SECRET);
    }
    const stranger = await developer(app, 'stranger2@example.com');
    expect((await stranger.agent.get(`${url}/credentials`)).status).toBe(404);
    expect(
      (
        await stranger
          .post(`${url}/credentials`)
          .send({ authType: 'bearer', secret: SECRET, expectedRevision: 0, expectedHost: HOST })
      ).status,
    ).toBe(404);
    expect((await del(stranger, `${url}/credentials`)).status).toBe(404);
    expect((await del(dev, `${url}/credentials`)).status).toBe(404);
  });
});

describe('08 REQ-002 主密钥未配置（开发环境）', () => {
  it('凭据写入返回 503，读取与撤销不受影响', async () => {
    const { app: bare } = await createTestApp({
      CREDENTIALS_MASTER_KEY: undefined as unknown as string,
    });
    try {
      await resetState(bare);
      await seedCapabilities(bare);
      const dev = await developer(bare, 'nokey@example.com');
      const { body } = await createDraft(dev, COMPLETE_DRAFT);
      const url = `/api/v1/developer/agents/${body.id as string}/credentials`;
      const res = await dev
        .post(url)
        .send({ authType: 'bearer', secret: SECRET, expectedRevision: 0, expectedHost: HOST });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('SERVICE_UNAVAILABLE');
      expect((await dev.agent.get(url)).status).toBe(200);
    } finally {
      await bare.close();
    }
  });
});
