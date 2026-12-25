import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { CSRF_HEADER } from '@agent-studio/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Client, createTestApp, prismaOf, redisOf, resetState } from './helpers.js';
import {
  COMPLETE_DRAFT,
  createDraft,
  developer,
  seedCapabilities,
  withRoles,
} from './registry-helpers.js';

const TOKEN = 'api-agent-test-token-0123456789';
const serviceEntry = path.resolve(
  import.meta.dirname,
  '../../../agent-provider-service/src/server.mjs',
);

/** 以子进程启动 05 示例服务（mock 模式），从日志读取实际端口。 */
async function startProvider(imageDelayMs = 100): Promise<{ url: string; child: ChildProcess }> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serviceEntry], {
    env: {
      PATH: process.env.PATH,
      AGENT_SERVICE_TOKEN: TOKEN,
      PORT: '0',
      HOST: '127.0.0.1',
      DATA_DIR: mkdtempSync(path.join(os.tmpdir(), 'api-provider-')),
      MOCK_IMAGE_DELAY_MS: String(imageDelayMs),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const port = await new Promise<number>((resolve, reject) => {
    let buf = '';
    child.stdout!.on('data', (d: Buffer) => {
      buf += d.toString();
      const m = /"msg":"listening".*?"port":(\d+)/.exec(buf);
      if (m) resolve(Number(m[1]));
    });
    child.once('exit', (code) => reject(new Error(`provider exited ${code}`)));
  });
  return { url: `http://127.0.0.1:${port}`, child };
}

let app: INestApplication;
let provider: { url: string; child: ChildProcess };
beforeAll(async () => {
  provider = await startProvider();
  ({ app } = await createTestApp({
    AGENT_ALLOW_INSECURE_ENDPOINTS: 'true',
    CREDENTIALS_MASTER_KEY: randomBytes(32).toString('base64'),
  }));
}, 30_000);
afterAll(async () => {
  await app.close();
  provider?.child.kill('SIGTERM');
});
beforeEach(async () => {
  await resetState(app);
  await seedCapabilities(app);
});

const HOST = '127.0.0.1';

function syncDraft() {
  const { statusUrlTemplate: _omit, ...rest } = COMPLETE_DRAFT as Record<string, unknown>;
  return {
    ...rest,
    executionMode: 'sync',
    executeUrl: `${provider.url}/agents/copywriter/tasks`,
    healthUrl: `${provider.url}/health`,
    timeoutSeconds: 60,
    allowedArtifactTypes: ['text'],
  };
}

/** 开发者 + 已验证主机 + 已配置凭据的同步服务。 */
async function readyAgent(
  email: string,
  secret = TOKEN,
  draft: Record<string, unknown> = syncDraft(),
) {
  const dev = await developer(app, email);
  const { body } = await createDraft(dev, draft);
  const url = `/api/v1/developer/agents/${body.id as string}`;
  await verifyHost(dev);
  const put = await dev
    .post(`${url}/credentials`)
    .send({ authType: 'bearer', secret, expectedRevision: 0, expectedHost: HOST });
  expect(put.status).toBe(201);
  return { dev, id: body.id as string, url };
}

async function verifyHost(dev: Client) {
  const now = new Date();
  await prismaOf(app).hostVerification.create({
    data: {
      developerId: dev.userId,
      host: HOST,
      method: 'DNS',
      challengeValue: 'agent-marketplace-verification=test',
      status: 'VERIFIED',
      expiresAt: now,
      verifiedAt: now,
      validUntil: new Date(now.getTime() + 86400_000),
    },
  });
}

const blockers = async (dev: Client, url: string) =>
  ((await dev.agent.get(url)).body.publishBlockers as { code: string }[]).map((b) => b.code);
const runTest = (
  dev: Client,
  url: string,
  mode = 'contract',
  input: unknown = { prompt: '标语' },
) => dev.post(`${url}/test`).send({ mode, input });

describe('09 REQ-004 开发者接口测试（API）', () => {
  it('契约测试通过：记录逐项结果与脱敏摘要，提交前置条件不再缺少接口测试；草稿修改后显示过期', async () => {
    const { dev, url } = await readyAgent('pass@example.com');
    expect(await blockers(dev, url)).toContain('INTERFACE_TEST_MISSING');
    const res = await runTest(dev, url);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      mode: 'contract',
      passed: true,
      simulated: true,
      outdated: false,
    });
    expect((res.body.items as { status: string }[]).every((i) => i.status !== 'failed')).toBe(true);
    expect(res.text).not.toContain(TOKEN);
    const codes = await blockers(dev, url);
    expect(codes.filter((c) => c.startsWith('INTERFACE_TEST'))).toEqual([]);

    const rows = await prismaOf(app).agentTestRecord.findMany();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(TOKEN);
    const audits = await prismaOf(app).auditLog.findMany({ where: { action: 'agent_test.run' } });
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain(TOKEN);

    const agent = (await dev.agent.get(url)).body as { draftRevision: number };
    await dev
      .patch(url)
      .send({ draftRevision: agent.draftRevision, draft: { description: '改一下描述' } });
    expect(await blockers(dev, url)).toContain('INTERFACE_TEST_OUTDATED');
    const list = (await dev.agent.get(`${url}/tests`)).body as { outdated: boolean }[];
    expect(list).toHaveLength(1);
    expect(list[0]!.outdated).toBe(true);
  });

  it('平台保存的凭据错误（AT-06）：测试不通过，提交前置条件报告测试失败；结果中没有凭据', async () => {
    const wrong = 'wrong-token-but-long-enough-000';
    const { dev, url } = await readyAgent('wrong@example.com', wrong);
    const res = await runTest(dev, url);
    expect(res.status).toBe(200);
    expect(res.body.passed).toBe(false);
    const execute = (res.body.items as { id: string; status: string; detail?: string }[]).find(
      (i) => i.id === 'execute',
    );
    expect(execute).toMatchObject({ status: 'failed' });
    expect(execute?.detail).toContain('AGENT_AUTH_FAILED');
    expect(res.text).not.toContain(wrong);
    expect(JSON.stringify(await prismaOf(app).agentTestRecord.findMany())).not.toContain(wrong);
    expect(await blockers(dev, url)).toContain('INTERFACE_TEST_FAILED');
  });

  it('样例调用不计入发布前置条件；样例输入不合法时该项失败', async () => {
    const { dev, url } = await readyAgent('sample@example.com');
    const ok = await runTest(dev, url, 'sample');
    expect(ok.body).toMatchObject({ mode: 'sample', passed: true });
    expect(await blockers(dev, url)).toContain('INTERFACE_TEST_MISSING');
    const bad = await runTest(dev, url, 'sample', { prompt: '' });
    expect(bad.body.passed).toBe(false);
  });

  it('前置条件：配置不完整、未验证主机、未配置凭据时 409，不发起外部请求', async () => {
    const dev = await developer(app, 'pre@example.com');
    const incomplete = (await createDraft(dev, { name: '不完整' })).body.id as string;
    expect((await runTest(dev, `/api/v1/developer/agents/${incomplete}`)).status).toBe(409);
    const { body } = await createDraft(dev, syncDraft());
    const url = `/api/v1/developer/agents/${body.id as string}`;
    const unverified = await runTest(dev, url);
    expect(unverified.status).toBe(409);
    expect(unverified.body.message).toContain('归属验证');
    await verifyHost(dev);
    const noCred = await runTest(dev, url);
    expect(noCred.status).toBe(409);
    expect(noCred.body.message).toContain('服务凭据');
    expect(await prismaOf(app).agentTestRecord.count()).toBe(0);
  });

  it('频率与并发：每分钟最多 5 次；已有测试在进行时 409', async () => {
    const { dev, id, url } = await readyAgent('rate@example.com');
    await redisOf(app).set(`agent-test:lock:${id}`, 'other', 'PX', 5000);
    const busy = await runTest(dev, url);
    expect(busy.status).toBe(409);
    expect(busy.body.message).toContain('已有测试');
    await redisOf(app).del(`agent-test:lock:${id}`);
    for (let i = 0; i < 4; i += 1) expect((await runTest(dev, url, 'sample')).status).toBe(200);
    const limited = await runTest(dev, url, 'sample');
    expect(limited.status).toBe(429);
  });

  it('CR：测试通过后替换或撤销凭据，旧测试不再满足前置条件；记录保存所用凭据版本', async () => {
    const { dev, url } = await readyAgent('rotate@example.com');
    expect((await runTest(dev, url)).body.passed).toBe(true);
    const row = await prismaOf(app).agentTestRecord.findFirstOrThrow();
    expect(row).toMatchObject({ credentialVersion: 1 });
    expect(row.credentialId).toBeTruthy();
    expect((await blockers(dev, url)).filter((c) => c.startsWith('INTERFACE_TEST'))).toEqual([]);
    const replaced = await dev
      .post(`${url}/credentials`)
      .send({ authType: 'bearer', secret: `${TOKEN}-x`, expectedRevision: 1, expectedHost: HOST });
    expect(replaced.status).toBe(201);
    expect(await blockers(dev, url)).toContain('INTERFACE_TEST_CREDENTIAL_CHANGED');
    // 用新凭据重测（服务只接受原 Token，测试失败），恢复原 Token 后重测通过
    await dev
      .post(`${url}/credentials`)
      .send({ authType: 'bearer', secret: TOKEN, expectedRevision: 2, expectedHost: HOST });
    expect((await runTest(dev, url)).body.passed).toBe(true);
    expect((await blockers(dev, url)).filter((c) => c.startsWith('INTERFACE_TEST'))).toEqual([]);
    const revoked = await dev.agent
      .delete(`${url}/credentials`)
      .set(CSRF_HEADER, dev.csrf)
      .query({ expectedRevision: 3 });
    expect(revoked.status).toBe(204);
    expect(await blockers(dev, url)).toContain('INTERFACE_TEST_CREDENTIAL_CHANGED');
  });

  it('CR 第 2 轮：提交审核后替换凭据，审核通过时复核测试所用凭据并拒绝发布', async () => {
    const { dev, id, url } = await readyAgent('review-rotate@example.com');
    expect((await runTest(dev, url)).body.passed).toBe(true);
    const detail = (await dev.agent.get(url)).body as {
      draftRevision: number;
      publishBlockers: unknown[];
    };
    expect(detail.publishBlockers).toEqual([]);
    const submitted = await dev
      .post(`${url}/publish`)
      .send({ draftRevision: detail.draftRevision });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    const replaced = await dev.post(`${url}/credentials`).send({
      authType: 'bearer',
      secret: `${TOKEN}-wrong`,
      expectedRevision: 1,
      expectedHost: HOST,
    });
    expect(replaced.status).toBe(201);
    const reviewer = await withRoles(app, 'rv-rotate@example.com', ['USER', 'REVIEWER']);
    const approve = await reviewer
      .post(`/api/v1/admin/agents/${id}/approve`)
      .send({ draftRevision: detail.draftRevision, reviewRound: 1, note: '审核通过同意' });
    expect(approve.status).toBe(409);
    expect(approve.body.message).toContain('重新测试');
    expect(await prismaOf(app).agentVersion.count({ where: { agentId: id } })).toBe(0);
  });

  it('CR 第 2 轮：之后开始的测试已经落库时，较早开始的测试不写记录（防止旧结论覆盖新结论）', async () => {
    const { dev, id, url } = await readyAgent('stale@example.com');
    // 模拟：本测试的锁失效期间，另一个更晚开始的测试已完成并保存了失败结论
    await prismaOf(app).agentTestRecord.create({
      data: {
        agentId: id,
        draftRevision: 1,
        mode: 'CONTRACT',
        passed: false,
        durationMs: 1,
        items: [],
        createdById: dev.userId,
        startedAt: new Date(Date.now() + 60_000),
      },
    });
    const res = await runTest(dev, url);
    expect(res.status).toBe(409);
    expect(res.body.message).toContain('未保存');
    expect(await prismaOf(app).agentTestRecord.count({ where: { agentId: id } })).toBe(1);
    expect(await blockers(dev, url)).toContain('INTERFACE_TEST_FAILED');
  });

  it('CR：UUID 大小写变体共用同一把锁与同一个限流计数', async () => {
    const { dev, id, url } = await readyAgent('case@example.com');
    const upper = `/api/v1/developer/agents/${id.toUpperCase()}`;
    expect(upper).not.toBe(url);
    await redisOf(app).set(`agent-test:lock:${id}`, 'other', 'PX', 5000);
    expect((await runTest(dev, upper)).status).toBe(409);
    await redisOf(app).del(`agent-test:lock:${id}`);
    for (let i = 0; i < 4; i += 1)
      expect((await runTest(dev, i % 2 ? url : upper, 'sample')).status).toBe(200);
    expect((await runTest(dev, upper, 'sample')).status).toBe(429);
  });

  it('参数与权限：未知字段与非对象输入 400；他人的服务 404', async () => {
    const { url } = await readyAgent('owner@example.com');
    const other = await developer(app, 'other@example.com');
    expect((await runTest(other, url)).status).toBe(404);
    expect((await other.agent.get(`${url}/tests`)).status).toBe(404);
    const { dev, url: myUrl } = await readyAgent('params@example.com');
    expect((await dev.post(`${myUrl}/test`).send({ mode: 'contract', input: [] })).status).toBe(
      400,
    );
    expect(
      (await dev.post(`${myUrl}/test`).send({ mode: 'contract', input: {}, token: 'x' })).status,
    ).toBe(400);
  });
});

describe('09 长任务支持：协议测试后转入后台端到端（API）', () => {
  let slow: { url: string; child: ChildProcess };
  beforeAll(async () => {
    slow = await startProvider(600_000);
  }, 30_000);
  afterAll(() => {
    slow?.child.kill('SIGTERM');
  });
  const asyncDraft = () => ({
    ...syncDraft(),
    executionMode: 'async',
    executeUrl: `${slow.url}/agents/image/tasks`,
    statusUrlTemplate: `${slow.url}/agents/image/tasks/{externalTaskId}`,
    healthUrl: `${slow.url}/health`,
    timeoutSeconds: 1800,
    allowedArtifactTypes: ['image'],
  });

  it('慢任务：协议检查通过后记录为 PENDING 并写 Outbox；端到端进行中不能提交审核；快照不含凭据', async () => {
    const { dev, id, url } = await readyAgent('long@example.com', TOKEN, asyncDraft());
    const t0 = Date.now();
    const res = await runTest(dev, url, 'contract', { prompt: '一段很长的视频' });
    expect(res.status).toBe(200);
    // 不再等到 120 秒测试时限：受理后约 15 秒的等待窗口结束即返回
    expect(Date.now() - t0).toBeLessThan(40_000);
    expect(res.body).toMatchObject({ passed: false, e2eStatus: 'PENDING' });
    const items = Object.fromEntries(
      (res.body.items as { id: string; status: string }[]).map((i) => [i.id, i.status]),
    );
    expect(items).toMatchObject({
      execute: 'passed',
      'async.status': 'passed',
      'async.terminal': 'pending',
      'output.schema': 'pending',
      'idempotency.replay': 'passed',
      'async.not_found': 'passed',
    });
    expect(Object.values(items)).not.toContain('failed');

    const row = await prismaOf(app).agentTestRecord.findFirstOrThrow({ where: { agentId: id } });
    expect(row.e2eStatus).toBe('PENDING');
    expect(row.completedAt).toBeNull();
    expect(row.e2eDeadline!.getTime() - row.startedAt.getTime()).toBe(1800_000);
    expect(row.e2eNextPollAt).not.toBeNull();
    const state = row.e2eState as {
      externalTaskId: string;
      host: string;
      target: { statusUrlTemplate: string };
    };
    expect(state.host).toBe(HOST);
    expect(state.externalTaskId).toBeTruthy();
    expect(state.target.statusUrlTemplate).toBe(asyncDraft().statusUrlTemplate);
    expect(JSON.stringify(row)).not.toContain(TOKEN);
    expect(res.body.e2eDeadline).toBe(row.e2eDeadline!.toISOString());

    const outbox = await prismaOf(app).outboxEvent.findMany({
      where: { topic: 'agent-test-status' },
    });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      dedupKey: `agent-test:${row.id}:1`,
      payload: { kind: 'agent-test', recordId: row.id, pollNo: 1 },
    });

    const codes = await blockers(dev, url);
    expect(codes).toContain('INTERFACE_TEST_PENDING');
    expect(codes).not.toContain('INTERFACE_TEST_FAILED');
    const list = (await dev.agent.get(`${url}/tests`)).body as { e2eStatus: string }[];
    expect(list[0]!.e2eStatus).toBe('PENDING');

    // Worker 写回通过后，前置条件不再报告接口测试问题
    await prismaOf(app).agentTestRecord.update({
      where: { id: row.id },
      data: { e2eStatus: 'PASSED', passed: true, completedAt: new Date() },
    });
    expect((await blockers(dev, url)).filter((c) => c.startsWith('INTERFACE_TEST'))).toEqual([]);
    // CR A-03：24 小时有效期从端到端完成时算（协议测试结束于 25 小时前，完成于刚才）
    await prismaOf(app).agentTestRecord.update({
      where: { id: row.id },
      data: { createdAt: new Date(Date.now() - 25 * 3600_000) },
    });
    expect(await blockers(dev, url)).not.toContain('INTERFACE_TEST_EXPIRED');
  }, 60_000);

  it('协议测试内已到终态的异步服务：不写 Outbox，e2eStatus 为空', async () => {
    const draft = {
      ...asyncDraft(),
      executeUrl: `${provider.url}/agents/image/tasks`,
      statusUrlTemplate: `${provider.url}/agents/image/tasks/{externalTaskId}`,
      healthUrl: `${provider.url}/health`,
    };
    const { dev, url } = await readyAgent('fast@example.com', TOKEN, draft);
    const res = await runTest(dev, url, 'contract', { prompt: '一张图' });
    expect(res.body).toMatchObject({ passed: true, e2eStatus: null });
    expect(await prismaOf(app).outboxEvent.count({ where: { topic: 'agent-test-status' } })).toBe(
      0,
    );
    const row = await prismaOf(app).agentTestRecord.findFirstOrThrow();
    expect(row.completedAt).not.toBeNull();
  });
});
