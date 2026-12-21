import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../src/client';
import { seedCapabilities } from '../src/repositories/registry';
import { resetDatabase } from '../src/test-utils/reset';
import { makeDeveloper, makePublishedAgent } from './registry-fixtures';

const prisma = createPrismaClient(process.env.DATABASE_URL_TEST!);
afterAll(() => prisma.$disconnect());
beforeEach(() => resetDatabase(prisma));

describe('07 DES-001 能力字典', () => {
  it('种子幂等，且不覆盖管理员对名称与启用状态的修改', async () => {
    await seedCapabilities(prisma);
    await prisma.capability.update({
      where: { id: 'text.review' },
      data: { enabled: false, name: '改过的名字' },
    });
    await seedCapabilities(prisma);
    const all = await prisma.capability.findMany({ orderBy: { sortOrder: 'asc' } });
    expect(all.map((c) => c.id)).toEqual([
      'text.copywrite',
      'text.research',
      'text.analysis',
      'text.review',
      'image.generate',
      'code.generate',
    ]);
    expect(all.find((c) => c.id === 'text.review')).toMatchObject({
      enabled: false,
      name: '改过的名字',
    });
  });
});

describe('07 REQ-004 版本冻结约束', () => {
  it('(agent_id, version) 唯一；每个 Agent 只有一个 ACTIVE 版本', async () => {
    const dev = await makeDeveloper(prisma);
    const { agent, version } = await makePublishedAgent(prisma, dev.id);
    const base = {
      agentId: agent.id,
      snapshot: {},
      protocolVersion: 'marketplace-http-v1',
      executionMode: 'sync',
      visibility: 'PUBLIC' as const,
      priceMode: 'free',
      priceCredits: 0,
      limits: {},
      dataPolicy: 'task-input-only',
    };
    await expect(
      prisma.agentVersion.create({ data: { ...base, version: 1, status: 'SUPERSEDED' } }),
    ).rejects.toMatchObject({ code: 'P2002' });
    await expect(prisma.agentVersion.create({ data: { ...base, version: 2 } })).rejects.toThrow();
    // 旧版本标为 SUPERSEDED 后可以新建 ACTIVE 版本
    await prisma.agentVersion.update({ where: { id: version.id }, data: { status: 'SUPERSEDED' } });
    await expect(
      prisma.agentVersion.create({ data: { ...base, version: 2 } }),
    ).resolves.toBeTruthy();
  });

  it('冻结列不可修改、版本不可删除、状态不能从 SUPERSEDED 改回', async () => {
    const dev = await makeDeveloper(prisma);
    const { version } = await makePublishedAgent(prisma, dev.id);
    await expect(
      prisma.agentVersion.update({
        where: { id: version.id },
        data: { snapshot: { hacked: true } },
      }),
    ).rejects.toThrow(/immutable/);
    await expect(
      prisma.agentVersion.update({ where: { id: version.id }, data: { priceCredits: 999 } }),
    ).rejects.toThrow(/immutable/);
    await expect(
      prisma.$executeRaw`DELETE FROM agent_versions WHERE id = ${version.id}::uuid`,
    ).rejects.toThrow(/immutable/);
    await prisma.agentVersion.update({ where: { id: version.id }, data: { status: 'SUPERSEDED' } });
    await expect(
      prisma.agentVersion.update({ where: { id: version.id }, data: { status: 'ACTIVE' } }),
    ).rejects.toThrow(/ACTIVE to SUPERSEDED/);
  });

  it('Endpoint 与能力 Schema 不可修改或删除', async () => {
    const dev = await makeDeveloper(prisma);
    const { version } = await makePublishedAgent(prisma, dev.id);
    await expect(
      prisma.agentEndpoint.update({
        where: { agentVersionId: version.id },
        data: { executeUrl: 'https://evil.example.com/' },
      }),
    ).rejects.toThrow(/append-only/);
    await expect(
      prisma.$executeRaw`DELETE FROM agent_capabilities WHERE agent_version_id = ${version.id}::uuid`,
    ).rejects.toThrow(/append-only/);
  });

  it('CR 回归：版本封存——发布后不能追加能力；不能对版本做空操作更新', async () => {
    const dev = await makeDeveloper(prisma);
    const { version } = await makePublishedAgent(prisma, dev.id);
    const extraCapability = {
      agentVersionId: version.id,
      capabilityId: 'text.research',
      inputSchema: {},
      outputSchema: {},
    };
    await expect(prisma.agentCapability.create({ data: extraCapability })).rejects.toThrow(
      /agent_capabilities can only be inserted in the transaction that creates the version/,
    );
    // 空操作更新会刷新 xmin，进而绕过封存：必须被拒绝
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`UPDATE agent_versions SET status = status WHERE id = ${version.id}::uuid`;
        await tx.agentCapability.create({ data: extraCapability });
      }),
    ).rejects.toThrow(/ACTIVE to SUPERSEDED/);
    expect(await prisma.agentCapability.count({ where: { agentVersionId: version.id } })).toBe(1);
  });

  it('CR 回归：版本封存——没有 Endpoint 的版本提交后不能补写；切为 SUPERSEDED 的同一事务也不能补写', async () => {
    const dev = await makeDeveloper(prisma);
    const agent = await prisma.agent.create({
      data: { developerId: dev.id, name: 'No Endpoint', draft: {} },
    });
    const bare = await prisma.agentVersion.create({
      data: {
        agentId: agent.id,
        version: 1,
        snapshot: {},
        protocolVersion: 'marketplace-http-v1',
        executionMode: 'sync',
        visibility: 'PUBLIC',
        priceMode: 'free',
        priceCredits: 0,
        limits: {},
        dataPolicy: 'task-input-only',
      },
    });
    const endpoint = (agentVersionId: string) => ({
      agentVersionId,
      agentId: agent.id,
      executeUrl: 'https://evil.example.com/run',
      healthUrl: 'https://evil.example.com/health',
      host: 'evil.example.com',
    });
    await expect(prisma.agentEndpoint.create({ data: endpoint(bare.id) })).rejects.toThrow(
      /agent_endpoints can only be inserted in the transaction that creates the version/,
    );
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.agentVersion.update({ where: { id: bare.id }, data: { status: 'SUPERSEDED' } });
        await tx.agentEndpoint.create({ data: endpoint(bare.id) });
      }),
    ).rejects.toThrow(/agent_endpoints can only be inserted/);
    // 对照：在创建版本的同一事务中写入 Endpoint 可以成功
    const ok = await prisma.$transaction(async (tx) => {
      await tx.agentVersion.update({ where: { id: bare.id }, data: { status: 'SUPERSEDED' } });
      const v2 = await tx.agentVersion.create({
        data: {
          // 价格版本属于版本 1，不能复用（11 触发器为版本 2 自动创建）
          ...(({ id: _i, status: _s, publishedAt: _p, priceVersionId: _pv, ...rest }) => rest)(
            bare,
          ),
          version: 2,
          snapshot: {},
          limits: {},
        },
      });
      return tx.agentEndpoint.create({ data: endpoint(v2.id) });
    });
    expect(ok.host).toBe('evil.example.com');
    expect(await prisma.agentEndpoint.count({ where: { agentVersionId: bare.id } })).toBe(0);
  });

  it('已发布 Agent 必须有当前版本；禁用必须记录禁用前状态；不能删除有版本的 Agent', async () => {
    const dev = await makeDeveloper(prisma);
    const draft = await prisma.agent.create({
      data: { developerId: dev.id, name: 'x', draft: {} },
    });
    await expect(
      prisma.agent.update({ where: { id: draft.id }, data: { status: 'PUBLISHED' } }),
    ).rejects.toThrow();
    await expect(
      prisma.agent.update({ where: { id: draft.id }, data: { status: 'DISABLED' } }),
    ).rejects.toThrow();
    const { agent } = await makePublishedAgent(prisma, dev.id);
    await expect(prisma.agent.delete({ where: { id: agent.id } })).rejects.toThrow();
  });

  it('两个 Agent 可以共用同一主机的不同 Endpoint', async () => {
    const dev = await makeDeveloper(prisma);
    await makePublishedAgent(prisma, dev.id, { host: 'shared.example.com' });
    await makePublishedAgent(prisma, dev.id, { host: 'shared.example.com' });
    expect(await prisma.agentEndpoint.count({ where: { host: 'shared.example.com' } })).toBe(2);
  });
});
