import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { VERIFICATION_VALUE_PREFIX } from '@agent-studio/contracts';
import { OwnershipProbe } from '../src/verification/ownership-probe.js';
import { type Client, createTestApp, prismaOf, resetState } from './helpers.js';
import {
  COMPLETE_DRAFT,
  createDraft,
  developer,
  seedCapabilities,
  withRoles,
} from './registry-helpers.js';

let app: INestApplication;
const stubFile = path.join(mkdtempSync(path.join(os.tmpdir(), 'verify-stub-')), 'stub.json');
const setStub = (stub: { dns?: Record<string, string[]>; http?: Record<string, string> }) =>
  writeFileSync(stubFile, JSON.stringify(stub));

beforeAll(async () => {
  ({ app } = await createTestApp({ VERIFICATION_STUB_FILE: stubFile }));
});
afterAll(() => app.close());
beforeEach(async () => {
  await resetState(app);
  await seedCapabilities(app);
  setStub({});
});
afterEach(() => vi.restoreAllMocks());

const RECORD = '_agent-marketplace-challenge.agent.example.com';
const FILE = 'https://agent.example.com/.well-known/agent-marketplace-challenge.txt';

async function agentOf(dev: Client, draft: Record<string, unknown> = COMPLETE_DRAFT) {
  const { body } = await createDraft(dev, draft);
  return `/api/v1/developer/agents/${body.id as string}`;
}
const blockers = async (dev: Client, url: string) =>
  ((await dev.agent.get(url)).body.publishBlockers as { code: string }[]).map((b) => b.code);

describe('08 REQ-001 域名归属验证', () => {
  it('DNS：生成挑战 → 错误内容 422（记录最近错误）→ 正确内容通过；提交前置条件不再缺少归属验证', async () => {
    const dev = await developer(app, 'dns@example.com');
    const url = await agentOf(dev);
    expect((await dev.agent.get(`${url}/verify`)).body).toMatchObject({
      host: 'agent.example.com',
      status: 'NONE',
      challenge: null,
    });
    expect(await blockers(dev, url)).toContain('OWNERSHIP_NOT_VERIFIED');

    const created = await dev.post(`${url}/verify`).send({ method: 'dns' });
    expect(created.status).toBe(200);
    const challenge = created.body.challenge;
    expect(challenge).toMatchObject({ method: 'dns', recordName: RECORD, fileUrl: null });
    // 32 字节随机数的 base64url 为 43 个字符
    expect(challenge.value).toMatch(new RegExp(`^${VERIFICATION_VALUE_PREFIX}[A-Za-z0-9_-]{43}$`));
    const ttlHours = (Date.parse(challenge.expiresAt) - Date.now()) / 3600_000;
    expect(ttlHours).toBeGreaterThan(71.9);
    expect(ttlHours).toBeLessThanOrEqual(72);

    setStub({ dns: { [RECORD]: ['agent-marketplace-verification=wrong'] } });
    const wrong = await dev.post(`${url}/verify`).send({ action: 'check' });
    expect(wrong.status).toBe(422);
    expect(wrong.body.code).toBe('VERIFICATION_FAILED');
    expect(wrong.body.message).not.toContain('wrong');
    expect((await dev.agent.get(`${url}/verify`)).body.challenge.lastError).toContain(RECORD);

    setStub({ dns: { [RECORD]: ['unrelated', challenge.value] } });
    const ok = await dev.post(`${url}/verify`).send({ action: 'check' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ status: 'VERIFIED', method: 'dns', challenge: null });
    const validDays = (Date.parse(ok.body.validUntil) - Date.now()) / 86400_000;
    expect(Math.round(validDays)).toBe(180);
    expect(await blockers(dev, url)).not.toContain('OWNERSHIP_NOT_VERIFIED');

    const prisma = prismaOf(app);
    const row = await prisma.hostVerification.findFirstOrThrow({ where: { status: 'VERIFIED' } });
    expect(row.evidence).toMatchObject({ method: 'dns', location: RECORD });
    expect(JSON.stringify(row.evidence)).not.toContain(challenge.value);
    expect(await prisma.auditLog.count({ where: { action: 'host_verification.verify' } })).toBe(1);
  });

  it('HTTP：挑战文件内容一致即通过，不一致 422', async () => {
    const dev = await developer(app, 'http@example.com');
    const url = await agentOf(dev);
    const { challenge } = (await dev.post(`${url}/verify`).send({ method: 'http' })).body;
    expect(challenge).toMatchObject({ method: 'http', fileUrl: FILE, recordName: null });
    setStub({ http: { [FILE]: 'something else' } });
    expect((await dev.post(`${url}/verify`).send({ action: 'check' })).status).toBe(422);
    setStub({ http: { [FILE]: `${challenge.value}\n` } });
    const ok = await dev.post(`${url}/verify`).send({ action: 'check' });
    expect(ok.body).toMatchObject({ status: 'VERIFIED', method: 'http' });
  });

  it('按主机复用：同一开发者的其他服务直接可用；换主机后需要验证新主机；不同开发者互不复用', async () => {
    const dev = await developer(app, 'reuse@example.com');
    const first = await agentOf(dev);
    const { challenge } = (await dev.post(`${first}/verify`).send({ method: 'dns' })).body;
    setStub({ dns: { [RECORD]: [challenge.value] } });
    await dev.post(`${first}/verify`).send({ action: 'check' });

    // 新服务、不同路径：直接复用
    const second = await agentOf(dev, {
      ...COMPLETE_DRAFT,
      name: '第二个',
      executeUrl: 'https://agent.example.com/agents/other/tasks',
    });
    expect((await dev.agent.get(`${second}/verify`)).body.status).toBe('VERIFIED');
    expect(await blockers(dev, second)).not.toContain('OWNERSHIP_NOT_VERIFIED');

    // 换主机：原验证不适用
    const detail = (await dev.agent.get(second)).body;
    await dev.patch(second).send({
      draftRevision: detail.draftRevision,
      draft: {
        executeUrl: 'https://new-host.example.com/run',
        healthUrl: 'https://new-host.example.com/health',
        statusUrlTemplate: 'https://new-host.example.com/tasks/{externalTaskId}',
      },
    });
    expect((await dev.agent.get(`${second}/verify`)).body).toMatchObject({
      host: 'new-host.example.com',
      status: 'NONE',
    });
    expect(await blockers(dev, second)).toContain('OWNERSHIP_NOT_VERIFIED');

    // 另一个开发者声明同一主机：需要自己验证；验证后审核详情提示多方声明
    const other = await developer(app, 'other@example.com');
    const theirs = await agentOf(other);
    expect((await other.agent.get(`${theirs}/verify`)).body.status).toBe('NONE');
    const c2 = (await other.post(`${theirs}/verify`).send({ method: 'dns' })).body.challenge;
    setStub({ dns: { [RECORD]: [challenge.value, c2.value] } });
    expect((await other.post(`${theirs}/verify`).send({ action: 'check' })).body.status).toBe(
      'VERIFIED',
    );
    const reviewer = await withRoles(app, 'rv-claims@example.com', ['USER', 'REVIEWER']);
    const adminDetail = await reviewer.agent.get(theirs.replace('/developer/', '/admin/'));
    expect(adminDetail.body.otherOwnershipClaims).toBe(1);
  });

  it('挑战过期 410；验证超过 180 天显示过期并阻止提交', async () => {
    const dev = await developer(app, 'expire@example.com');
    const url = await agentOf(dev);
    const { challenge } = (await dev.post(`${url}/verify`).send({ method: 'dns' })).body;
    const prisma = prismaOf(app);
    await prisma.hostVerification.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    setStub({ dns: { [RECORD]: [challenge.value] } });
    const gone = await dev.post(`${url}/verify`).send({ action: 'check' });
    expect(gone.status).toBe(410);
    expect(gone.body.code).toBe('CHALLENGE_EXPIRED');
    expect((await dev.agent.get(`${url}/verify`)).body.challenge).toBeNull();

    const fresh = (await dev.post(`${url}/verify`).send({ method: 'dns' })).body.challenge;
    setStub({ dns: { [RECORD]: [fresh.value] } });
    expect((await dev.post(`${url}/verify`).send({ action: 'check' })).status).toBe(200);
    await prisma.hostVerification.updateMany({
      where: { status: 'VERIFIED' },
      data: { validUntil: new Date(Date.now() - 1000) },
    });
    expect((await dev.agent.get(`${url}/verify`)).body.status).toBe('EXPIRED');
    expect(await blockers(dev, url)).toContain('OWNERSHIP_EXPIRED');
  });

  it('重新生成挑战后旧值立即失效；探测期间挑战过期或被替换返回 410，不会写成已验证', async () => {
    const dev = await developer(app, 'regen@example.com');
    const url = await agentOf(dev);
    const old = (await dev.post(`${url}/verify`).send({ method: 'dns' })).body.challenge;
    const fresh = (await dev.post(`${url}/verify`).send({ method: 'dns' })).body.challenge;
    expect(fresh.value).not.toBe(old.value);
    const prisma = prismaOf(app);
    const oldRow = await prisma.hostVerification.findFirstOrThrow({
      where: { challengeValue: old.value },
    });
    expect(oldRow.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
    // 旧值放上去不能通过
    setStub({ dns: { [RECORD]: [old.value] } });
    expect((await dev.post(`${url}/verify`).send({ action: 'check' })).status).toBe(422);

    // 探测过程中挑战到期（模拟慢 DNS 跨过 72 小时边界）
    const probe = app.get(OwnershipProbe);
    vi.spyOn(probe, 'txtRecords').mockImplementation(async () => {
      await prisma.hostVerification.updateMany({
        where: { challengeValue: fresh.value },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      return [fresh.value];
    });
    const late = await dev.post(`${url}/verify`).send({ action: 'check' });
    expect(late.status).toBe(410);
    expect(late.body.code).toBe('CHALLENGE_EXPIRED');
    expect((await dev.agent.get(`${url}/verify`)).body.status).toBe('NONE');

    // 探测过程中被新的挑战替换
    const third = (await dev.post(`${url}/verify`).send({ method: 'dns' })).body.challenge;
    vi.spyOn(probe, 'txtRecords').mockImplementation(async () => {
      await dev.post(`${url}/verify`).send({ method: 'dns' });
      return [third.value];
    });
    expect((await dev.post(`${url}/verify`).send({ action: 'check' })).status).toBe(410);
    expect(await prisma.hostVerification.count({ where: { status: 'VERIFIED' } })).toBe(0);
  });

  it('并发生成挑战（同开发者、同主机、不同服务）：始终只有一个有效挑战', async () => {
    const dev = await developer(app, 'race@example.com');
    const a = await agentOf(dev);
    const b = await agentOf(dev);
    const results = await Promise.all(
      [a, b, a, b, a, b].map((u) => dev.post(`${u}/verify`).send({ method: 'dns' })),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    const live = await prismaOf(app).hostVerification.findMany({
      where: { status: 'PENDING', expiresAt: { gt: new Date() } },
    });
    expect(live).toHaveLength(1);
    // 两个服务看到的是同一个挑战
    const va = (await dev.agent.get(`${a}/verify`)).body.challenge.value;
    const vb = (await dev.agent.get(`${b}/verify`)).body.challenge.value;
    expect(va).toBe(live[0]!.challengeValue);
    expect(vb).toBe(va);
    // 页面展示的挑战能实际通过检查（不会选中已作废的旧挑战）
    setStub({ dns: { [RECORD]: [va] } });
    expect((await dev.post(`${b}/verify`).send({ action: 'check' })).status).toBe(200);
  });

  it('检查等待锁期间挑战被替换：取得锁后按当前时间判断，返回 410，不写验证成功审计', async () => {
    const dev = await developer(app, 'lockwait@example.com');
    const url = await agentOf(dev);
    const { challenge } = (await dev.post(`${url}/verify`).send({ method: 'dns' })).body;
    setStub({ dns: { [RECORD]: [challenge.value] } });
    const prisma = prismaOf(app);
    const devRow = await prisma.user.findUniqueOrThrow({
      where: { email: 'lockwait@example.com' },
    });
    const key = `host-verification:${devRow.id}:agent.example.com`;
    let check: Promise<{ status: number }> | undefined;
    await prisma.$transaction(
      async (tx) => {
        // 模拟一次正在进行的重新生成：持有同一把锁，提交时作废当前挑战
        await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))) AS l`;
        check = dev
          .post(`${url}/verify`)
          .send({ action: 'check' })
          .then((r) => r);
        await new Promise((r) => setTimeout(r, 400));
        await tx.hostVerification.updateMany({
          where: { challengeValue: challenge.value },
          data: { expiresAt: new Date() },
        });
      },
      { timeout: 10_000 },
    );
    expect((await check!).status).toBe(410);
    expect(await prisma.hostVerification.count({ where: { status: 'VERIFIED' } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'host_verification.verify' } })).toBe(0);
  });

  it('主机名规范化：大小写与末尾点视为同一主机，验证结果互相复用', async () => {
    const dev = await developer(app, 'norm@example.com');
    const plain = await agentOf(dev);
    const dotted = await agentOf(dev, {
      ...COMPLETE_DRAFT,
      executeUrl: 'https://AGENT.Example.COM./agents/image/tasks',
      healthUrl: 'https://AGENT.Example.COM./health',
      statusUrlTemplate: 'https://AGENT.Example.COM./agents/image/tasks/{externalTaskId}',
    });
    expect((await dev.agent.get(`${dotted}/verify`)).body.host).toBe('agent.example.com');
    const { challenge } = (await dev.post(`${dotted}/verify`).send({ method: 'dns' })).body;
    expect(challenge.recordName).toBe(RECORD);
    setStub({ dns: { [RECORD]: [challenge.value] } });
    expect((await dev.post(`${dotted}/verify`).send({ action: 'check' })).status).toBe(200);
    expect((await dev.agent.get(`${plain}/verify`)).body.status).toBe('VERIFIED');
    expect(await blockers(dev, plain)).not.toContain('OWNERSHIP_NOT_VERIFIED');
  });

  it('参数与权限：没有执行地址 400、未生成挑战 409、未知字段 400、他人的服务 404', async () => {
    const dev = await developer(app, 'param@example.com');
    const bare = await agentOf(dev, { name: '没有地址' });
    expect((await dev.post(`${bare}/verify`).send({ method: 'dns' })).status).toBe(400);
    const url = await agentOf(dev);
    expect((await dev.post(`${url}/verify`).send({ action: 'check' })).status).toBe(409);
    expect((await dev.post(`${url}/verify`).send({ method: 'dns', action: 'check' })).status).toBe(
      400,
    );
    expect((await dev.post(`${url}/verify`).send({ method: 'ftp' })).status).toBe(400);
    const stranger = await developer(app, 'stranger@example.com');
    expect((await stranger.agent.get(`${url}/verify`)).status).toBe(404);
    expect((await stranger.post(`${url}/verify`).send({ method: 'dns' })).status).toBe(404);
  });
});
