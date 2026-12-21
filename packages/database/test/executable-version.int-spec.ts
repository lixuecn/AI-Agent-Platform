import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../src/client';
import { resolveExecutableVersion, resolveExecutableVersions } from '../src/repositories/registry';
import { resetDatabase } from '../src/test-utils/reset';
import { makeDeveloper, makePublishedAgent } from './registry-fixtures';

const prisma = createPrismaClient(process.env.DATABASE_URL_TEST!);
afterAll(() => prisma.$disconnect());
beforeEach(() => resetDatabase(prisma));

const reason = async (agentId: string, opts = {}) => {
  const r = await resolveExecutableVersion(prisma, agentId, opts);
  return r.ok ? 'OK' : r.reason;
};

describe('07 REQ-006 可执行判定', () => {
  it('已发布的公开 Agent 返回冻结版本、Endpoint 与能力', async () => {
    const dev = await makeDeveloper(prisma);
    const { agent } = await makePublishedAgent(prisma, dev.id);
    const r = await resolveExecutableVersion(prisma, agent.id, { viewerId: null });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.version.version).toBe(1);
    expect(r.value.version.endpoint?.executeUrl).toBe('https://agent.example.com/agents/x/tasks');
    expect(r.value.version.capabilities.map((c) => c.capabilityId)).toEqual(['text.copywrite']);
  });

  it('覆盖全部原因码：NOT_FOUND、NOT_PUBLISHED、PAUSED、DISABLED、PRIVATE、OFFLINE、DEVELOPER_INACTIVE', async () => {
    const dev = await makeDeveloper(prisma);
    expect(await reason('00000000-0000-4000-8000-000000000000')).toBe('NOT_FOUND');

    const draft = await prisma.agent.create({
      data: { developerId: dev.id, name: 'd', draft: {} },
    });
    expect(await reason(draft.id)).toBe('NOT_PUBLISHED');
    await prisma.agent.update({ where: { id: draft.id }, data: { status: 'IN_REVIEW' } });
    expect(await reason(draft.id)).toBe('NOT_PUBLISHED');

    const { agent } = await makePublishedAgent(prisma, dev.id);
    await prisma.agent.update({ where: { id: agent.id }, data: { status: 'PAUSED' } });
    expect(await reason(agent.id)).toBe('PAUSED');
    await prisma.agent.update({
      where: { id: agent.id },
      data: { status: 'DISABLED', disabledFromStatus: 'PAUSED', disabledReason: '风险' },
    });
    expect(await reason(agent.id)).toBe('DISABLED');

    const priv = await makePublishedAgent(prisma, dev.id, { visibility: 'PRIVATE' });
    const other = await makeDeveloper(prisma);
    expect(await reason(priv.agent.id, { viewerId: other.id })).toBe('PRIVATE');
    expect(await reason(priv.agent.id, { viewerId: null })).toBe('PRIVATE');
    expect(await reason(priv.agent.id, { viewerId: dev.id })).toBe('OK');

    const pub = await makePublishedAgent(prisma, dev.id);
    expect(await reason(pub.agent.id, { healthOf: async () => 'OFFLINE' })).toBe('OFFLINE');
    expect(await reason(pub.agent.id, { healthOf: async () => 'DEGRADED' })).toBe('OK');
    expect(await reason(pub.agent.id, { healthOf: async () => 'UNKNOWN' })).toBe('OK');

    // 开发者身份失效：撤销角色、资料被撤销、账号停用，任一即失败
    await prisma.user.update({ where: { id: dev.id }, data: { roles: ['USER'] } });
    expect(await reason(pub.agent.id)).toBe('DEVELOPER_INACTIVE');
    await prisma.user.update({ where: { id: dev.id }, data: { roles: ['USER', 'DEVELOPER'] } });
    await prisma.developerProfile.update({
      where: { userId: dev.id },
      data: { status: 'REVOKED' },
    });
    expect(await reason(pub.agent.id)).toBe('DEVELOPER_INACTIVE');
    await prisma.developerProfile.update({
      where: { userId: dev.id },
      data: { status: 'APPROVED' },
    });
    await prisma.user.update({ where: { id: dev.id }, data: { status: 'DISABLED' } });
    expect(await reason(pub.agent.id)).toBe('DEVELOPER_INACTIVE');
  });

  it('指定版本号：返回该版本；不存在的版本为 NOT_PUBLISHED', async () => {
    const dev = await makeDeveloper(prisma);
    const { agent } = await makePublishedAgent(prisma, dev.id);
    expect(await reason(agent.id, { version: 1 })).toBe('OK');
    expect(await reason(agent.id, { version: 2 })).toBe('NOT_PUBLISHED');
  });

  it('CR 回归：公开 v1 → 私有 v2 后，非所有者指定 version: 1 也被拒绝；所有者仍可取得', async () => {
    const dev = await makeDeveloper(prisma);
    const other = await makeDeveloper(prisma);
    const { agent } = await makePublishedAgent(prisma, dev.id);
    const v2 = await prisma.$transaction(async (tx) => {
      await tx.agentVersion.updateMany({
        where: { agentId: agent.id, status: 'ACTIVE' },
        data: { status: 'SUPERSEDED' },
      });
      return tx.agentVersion.create({
        data: {
          agentId: agent.id,
          version: 2,
          snapshot: {},
          protocolVersion: 'marketplace-http-v1',
          executionMode: 'sync',
          visibility: 'PRIVATE',
          priceMode: 'free',
          priceCredits: 0,
          limits: {},
          dataPolicy: 'task-input-only',
        },
      });
    });
    await prisma.agent.update({
      where: { id: agent.id },
      data: { currentVersionId: v2.id, visibility: 'PRIVATE' },
    });
    expect(await reason(agent.id, { viewerId: other.id })).toBe('PRIVATE');
    expect(await reason(agent.id, { viewerId: other.id, version: 1 })).toBe('PRIVATE');
    expect(await reason(agent.id, { viewerId: dev.id, version: 1 })).toBe('OK');
  });
});

describe('12 批量可执行判定与单个判定一致', () => {
  it('各种状态下批量结果与单个结果相同；OFFLINE 仍带版本；健康只认当前版本', async () => {
    const dev = await makeDeveloper(prisma);
    const other = await makeDeveloper(prisma);
    const ok = await makePublishedAgent(prisma, dev.id);
    const paused = await makePublishedAgent(prisma, dev.id);
    await prisma.agent.update({ where: { id: paused.agent.id }, data: { status: 'PAUSED' } });
    const priv = await makePublishedAgent(prisma, dev.id, { visibility: 'PRIVATE' });
    const noCred = await makePublishedAgent(prisma, dev.id, { withCredential: false });
    const offline = await makePublishedAgent(prisma, dev.id);
    await prisma.agentHealthState.create({
      data: { agentId: offline.agent.id, status: 'OFFLINE', agentVersionId: offline.version.id },
    });
    // 健康状态属于旧版本：视为 UNKNOWN，可执行
    const stale = await makePublishedAgent(prisma, dev.id);
    await prisma.agentHealthState.create({
      data: { agentId: stale.agent.id, status: 'OFFLINE', agentVersionId: ok.version.id },
    });
    // 凭据版本已销毁：该主机没有可解密的版本
    const wrongHost = await makePublishedAgent(prisma, dev.id);
    await prisma.agentCredentialVersion.updateMany({
      where: { credential: { agentId: wrongHost.agent.id } },
      data: {
        destroyedAt: new Date(),
        ciphertext: null,
        iv: null,
        authTag: null,
        wrappedKey: null,
      },
    });
    const draft = await prisma.agent.create({
      data: { developerId: dev.id, name: 'd', draft: {} },
    });
    const ids = [ok, paused, priv, noCred, offline, stale, wrongHost].map((x) => x.agent.id);
    ids.push(draft.id);

    for (const viewerId of [null, other.id, dev.id]) {
      const batch = await resolveExecutableVersions(prisma, ids, { viewerId });
      for (const id of ids)
        expect(batch.get(id)!.reason ?? 'OK').toBe(await reason(id, { viewerId }));
    }
    const batch = await resolveExecutableVersions(prisma, ids, { viewerId: null });
    expect(batch.get(offline.agent.id)!.reason).toBe('OFFLINE');
    expect(batch.get(offline.agent.id)!.version?.id).toBe(offline.version.id);
    expect(batch.get(stale.agent.id)!.health).toBe('UNKNOWN');
    expect(batch.get(ok.agent.id)!.version?.pricing?.mode).toBe('FREE');
    expect(batch.get(wrongHost.agent.id)!.reason).toBe('CREDENTIAL_REVOKED');
    expect(batch.has('00000000-0000-4000-8000-000000000000')).toBe(false);
    expect((await resolveExecutableVersions(prisma, [])).size).toBe(0);
  });
});
