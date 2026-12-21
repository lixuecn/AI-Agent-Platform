import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../src/client';
import {
  createEnvKeyWrapper,
  CredentialConflictError,
  CredentialKeyError,
  CredentialUnavailableError,
  parseMasterKey,
  putCredential,
  resolveForHost,
  resolveForInvocation,
  revokeCredential,
  usableCredentialRef,
} from '../src/repositories/credentials';
import { resolveExecutableVersion } from '../src/repositories/registry';
import { resetDatabase } from '../src/test-utils/reset';
import { makeDeveloper } from './registry-fixtures';

const prisma = createPrismaClient(process.env.DATABASE_URL_TEST!);
afterAll(() => prisma.$disconnect());
beforeEach(() => resetDatabase(prisma));

const newKey = () => randomBytes(32).toString('base64');
const wrapper = createEnvKeyWrapper(newKey());
const SECRET = 'sk-agent-service-token-PLAINTEXT-0042';
const HOST = 'agent.example.com';

/** 已发布 Agent（执行地址在 host 上），版本引用其凭据。 */
async function publishedAgent(developerId: string) {
  const agent = await prisma.agent.create({
    data: { developerId, name: 'Cred Agent', draft: {}, draftStatus: 'CLEAN' },
  });
  const credential = await prisma.agentCredential.create({
    data: { agentId: agent.id, developerId },
  });
  return { agent, credentialRef: credential.id };
}

async function publishVersion(
  agentId: string,
  credentialRef: string,
  version: number,
  host: string,
) {
  return prisma.$transaction(async (tx) => {
    await tx.agentVersion.updateMany({
      where: { agentId, status: 'ACTIVE' },
      data: { status: 'SUPERSEDED' },
    });
    const v = await tx.agentVersion.create({
      data: {
        agentId,
        version,
        snapshot: {},
        protocolVersion: 'marketplace-http-v1',
        executionMode: 'sync',
        visibility: 'PUBLIC',
        priceMode: 'free',
        priceCredits: 0,
        limits: {},
        dataPolicy: 'task-input-only',
        credentialRef,
        endpoint: {
          create: {
            agentId,
            executeUrl: `https://${host}/run`,
            healthUrl: `https://${host}/health`,
            host,
          },
        },
      },
    });
    await tx.agent.update({
      where: { id: agentId },
      data: { status: 'PUBLISHED', currentVersionId: v.id, visibility: 'PUBLIC' },
    });
    return v;
  });
}

async function setup(secret = SECRET) {
  const dev = await makeDeveloper(prisma);
  const { agent, credentialRef } = await publishedAgent(dev.id);
  const put = await putCredential(prisma, wrapper, {
    developerId: dev.id,
    agentId: agent.id,
    host: HOST,
    secret,
    expectedRevision: 0,
  });
  const version = await publishVersion(agent.id, credentialRef, 1, HOST);
  return { dev, agent, version, credential: put };
}

/** 扫描 public schema 下全部表的全部列（行转 JSON 文本，bytea 以十六进制出现）。 */
async function databaseContains(needle: string): Promise<string[]> {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'`;
  const hits: string[] = [];
  const hex = Buffer.from(needle).toString('hex');
  for (const { tablename } of tables) {
    const rows = await prisma.$queryRawUnsafe<{ j: string }[]>(
      `SELECT row_to_json(t)::text AS j FROM "${tablename}" t`,
    );
    if (rows.some((r) => r.j.includes(needle) || r.j.includes(hex))) hits.push(tablename);
  }
  return hits;
}

describe('08 REQ-002 凭据信封加密存储', () => {
  it('写入后数据库任何表、任何列都没有明文（含十六进制形式）；只保存末尾 4 位掩码', async () => {
    const { credential } = await setup();
    expect(credential).toMatchObject({
      status: 'ACTIVE',
      maskedTail: '0042',
      version: 1,
      revision: 1,
      hostConfigured: true,
    });
    expect(await databaseContains(SECRET)).toEqual([]);
    expect(await databaseContains('PLAINTEXT')).toEqual([]);
    const v = await prisma.agentCredentialVersion.findFirstOrThrow({
      where: { credentialId: credential.credentialRef },
    });
    expect(v).toMatchObject({ keyVersion: 1, host: HOST, maskedTail: '0042', destroyedAt: null });
    expect(v.iv?.length).toBe(12);
    expect(v.authTag?.length).toBe(16);
    expect(v.wrappedKey?.length).toBe(12 + 16 + 32);
  });

  it('网关解密得到明文；SecretValue 序列化、字符串化、inspect 都只有占位符', async () => {
    const { version, credential } = await setup();
    const r = await resolveForInvocation(prisma, wrapper, credential.credentialRef, version.id);
    expect(r.authType).toBe('bearer');
    expect(r.secret.reveal()).toBe(SECRET);
    const leaks = [
      JSON.stringify({ r }),
      String(r.secret),
      `${r.secret}`,
      inspect(r, { depth: 5 }),
    ];
    for (const text of leaks) expect(text).not.toContain(SECRET);
  });

  it('同主机替换：credentialRef 不变、版本 +1，旧版本密文立即销毁，只能解密出新凭据', async () => {
    const { dev, agent, version, credential } = await setup();
    const replaced = await putCredential(prisma, wrapper, {
      developerId: dev.id,
      agentId: agent.id,
      host: HOST,
      secret: 'new-service-token-ABCDEFGH-9999',
      expectedRevision: credential.revision,
    });
    expect(replaced).toMatchObject({
      credentialRef: credential.credentialRef,
      version: 2,
      revision: 2,
      maskedTail: '9999',
    });
    const versions = await prisma.agentCredentialVersion.findMany({
      where: { credentialId: credential.credentialRef },
      orderBy: { version: 'asc' },
    });
    expect(versions.map((v) => [v.version, v.ciphertext === null, v.wrappedKey === null])).toEqual([
      [1, true, true],
      [2, false, false],
    ]);
    expect(versions[0]!.destroyedAt).not.toBeNull();
    const r = await resolveForInvocation(prisma, wrapper, credential.credentialRef, version.id);
    expect(r.secret.reveal()).toBe('new-service-token-ABCDEFGH-9999');
  });

  it('CR 回归：换主机后旧主机的发布版本拿不到新主机的凭据，各自解密各自的', async () => {
    const { dev, agent, version: onA, credential } = await setup();
    const NEW_HOST = 'new-host.example.com';
    await putCredential(prisma, wrapper, {
      developerId: dev.id,
      agentId: agent.id,
      host: NEW_HOST,
      secret: 'token-for-new-host-BBBBBBBB',
      expectedRevision: credential.revision,
    });
    // 旧主机的版本仍解密出旧主机的凭据，绝不会拿到新主机的
    const a = await resolveForInvocation(prisma, wrapper, credential.credentialRef, onA.id);
    expect(a.secret.reveal()).toBe(SECRET);
    const onB = await publishVersion(agent.id, credential.credentialRef, 2, NEW_HOST);
    const b = await resolveForInvocation(prisma, wrapper, credential.credentialRef, onB.id);
    expect(b.secret.reveal()).toBe('token-for-new-host-BBBBBBBB');
    // 第三个从未配置过的主机：既不能解密也不可执行
    const onC = await publishVersion(agent.id, credential.credentialRef, 3, 'third.example.com');
    await expect(
      resolveForInvocation(prisma, wrapper, credential.credentialRef, onC.id),
    ).rejects.toMatchObject({ reason: 'HOST_MISMATCH' });
    const r = await resolveExecutableVersion(prisma, agent.id);
    expect(!r.ok && r.reason).toBe('CREDENTIAL_REVOKED');
    expect(await usableCredentialRef(prisma, agent.id, 'third.example.com')).toBeNull();
    expect(await usableCredentialRef(prisma, agent.id, NEW_HOST)).toBe(credential.credentialRef);
  });

  it('CR 回归：修订号不一致时拒绝写入（旧页面或离线恢复的写入不能覆盖撤销）', async () => {
    const { dev, agent, credential } = await setup();
    await revokeCredential(prisma, agent.id);
    await expect(
      putCredential(prisma, wrapper, {
        developerId: dev.id,
        agentId: agent.id,
        host: HOST,
        secret: 'stale-page-token-CCCCCCCCC',
        expectedRevision: credential.revision,
      }),
    ).rejects.toBeInstanceOf(CredentialConflictError);
    const row = await prisma.agentCredential.findUniqueOrThrow({ where: { agentId: agent.id } });
    expect(row).toMatchObject({ status: 'REVOKED', revision: 2 });
  });

  it('CR 回归：晚到的撤销（修订号已过期）不能销毁之后写入的新凭据', async () => {
    const { dev, agent, version, credential } = await setup();
    // 另一页面先替换（revision 1 → 2）
    await putCredential(prisma, wrapper, {
      developerId: dev.id,
      agentId: agent.id,
      host: HOST,
      secret: 'newer-token-DDDDDDDDDDDD',
      expectedRevision: credential.revision,
    });
    await expect(
      revokeCredential(prisma, agent.id, { expectedRevision: credential.revision }),
    ).rejects.toBeInstanceOf(CredentialConflictError);
    const r = await resolveForInvocation(prisma, wrapper, credential.credentialRef, version.id);
    expect(r.secret.reveal()).toBe('newer-token-DDDDDDDDDDDD');
  });

  it('并发首次写入：只产生一个凭据，后到的请求因修订号冲突被拒绝', async () => {
    const dev = await makeDeveloper(prisma);
    const agent = await prisma.agent.create({
      data: { developerId: dev.id, name: 'Race', draft: {} },
    });
    const results = await Promise.allSettled(
      ['first-token-AAAAAAAAAAAA', 'second-token-BBBBBBBBBBB'].map((secret) =>
        putCredential(prisma, wrapper, {
          developerId: dev.id,
          agentId: agent.id,
          host: HOST,
          secret,
          expectedRevision: 0,
        }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(CredentialConflictError);
    expect(await prisma.agentCredential.count({ where: { agentId: agent.id } })).toBe(1);
  });

  it('密文与行绑定：把凭据 A 的密文挪给凭据 B 无法解密；主密钥不对无法解密', async () => {
    const a = await setup();
    const b = await setup('token-of-agent-b-XXXXXXXX');
    const live = await prisma.agentCredentialVersion.findFirstOrThrow({
      where: { credentialId: a.credential.credentialRef, destroyedAt: null },
    });
    await prisma.agentCredentialVersion.updateMany({
      where: { credentialId: b.credential.credentialRef },
      data: {
        ciphertext: null,
        iv: null,
        authTag: null,
        wrappedKey: null,
        destroyedAt: new Date(),
      },
    });
    await prisma.agentCredentialVersion.create({
      data: {
        credentialId: b.credential.credentialRef,
        version: 2,
        host: HOST,
        ciphertext: live.ciphertext,
        iv: live.iv,
        authTag: live.authTag,
        wrappedKey: live.wrappedKey,
        keyVersion: 1,
        maskedTail: 'XXXX',
      },
    });
    await expect(
      resolveForInvocation(prisma, wrapper, b.credential.credentialRef, b.version.id),
    ).rejects.toThrow();
    const otherKey = createEnvKeyWrapper(newKey());
    await expect(
      resolveForInvocation(prisma, otherKey, a.credential.credentialRef, a.version.id),
    ).rejects.toThrow();
  });

  it('密文版本只能销毁一次：不能改写、恢复或删除', async () => {
    const { credential } = await setup();
    const v = await prisma.agentCredentialVersion.findFirstOrThrow({
      where: { credentialId: credential.credentialRef },
    });
    await expect(
      prisma.agentCredentialVersion.update({
        where: { id: v.id },
        data: { ciphertext: new Uint8Array([9, 9]) },
      }),
    ).rejects.toThrow(/destroyed once/);
    await expect(
      prisma.agentCredentialVersion.update({
        where: { id: v.id },
        data: { host: 'evil.example.com' },
      }),
    ).rejects.toThrow(/destroyed once/);
    await expect(
      prisma.$executeRaw`DELETE FROM agent_credential_versions WHERE id = ${v.id}::uuid`,
    ).rejects.toThrow(/cannot be deleted/);
    await prisma.agentCredentialVersion.update({
      where: { id: v.id },
      data: {
        ciphertext: null,
        iv: null,
        authTag: null,
        wrappedKey: null,
        destroyedAt: new Date(),
      },
    });
    await expect(
      prisma.agentCredentialVersion.update({
        where: { id: v.id },
        data: {
          destroyedAt: null,
          ciphertext: v.ciphertext,
          iv: v.iv,
          authTag: v.authTag,
          wrappedKey: v.wrappedKey,
        },
      }),
    ).rejects.toThrow(/destroyed once/);
  });

  it('主密钥格式校验：长度不是 32 字节或不是规范 base64 时拒绝', () => {
    expect(() => parseMasterKey(randomBytes(16).toString('base64'))).toThrow(CredentialKeyError);
    expect(() => parseMasterKey('not base64!!')).toThrow(CredentialKeyError);
    expect(parseMasterKey(newKey())).toHaveLength(32);
  });
});

describe('08 REQ-003 凭据使用与撤销', () => {
  it('撤销后：解密被拒绝、可执行判定 CREDENTIAL_REVOKED；按最新修订号重新写入后恢复', async () => {
    const { dev, agent, version, credential } = await setup();
    expect((await resolveExecutableVersion(prisma, agent.id)).ok).toBe(true);
    const revoked = await revokeCredential(prisma, agent.id, { expectedRevision: 1 });
    expect(revoked).toMatchObject({ changed: true, summary: { status: 'REVOKED', revision: 2 } });
    // 重复撤销不再发生状态转换
    expect((await revokeCredential(prisma, agent.id))?.changed).toBe(false);
    expect(
      await prisma.agentCredentialVersion.count({
        where: { credentialId: credential.credentialRef, destroyedAt: null },
      }),
    ).toBe(0);
    await expect(
      resolveForInvocation(prisma, wrapper, credential.credentialRef, version.id),
    ).rejects.toMatchObject({ reason: 'REVOKED' });
    const r = await resolveExecutableVersion(prisma, agent.id);
    expect(!r.ok && r.reason).toBe('CREDENTIAL_REVOKED');

    await putCredential(prisma, wrapper, {
      developerId: dev.id,
      agentId: agent.id,
      host: HOST,
      secret: 'rotated-after-revoke-123456',
      expectedRevision: 2,
    });
    expect((await resolveExecutableVersion(prisma, agent.id)).ok).toBe(true);
  });

  it('版本未引用该凭据时拒绝解密（不能拿别的服务的凭据 ID 解密）', async () => {
    const a = await setup();
    const b = await setup('token-of-agent-b-YYYYYYYY');
    await expect(
      resolveForInvocation(prisma, wrapper, a.credential.credentialRef, b.version.id),
    ).rejects.toBeInstanceOf(CredentialUnavailableError);
  });

  it('发布复核加锁：事务内读取凭据时，并发撤销必须等待事务结束', async () => {
    const { agent } = await setup();
    let revokedAt = 0;
    let committedAt = 0;
    await prisma.$transaction(async (tx) => {
      expect(await usableCredentialRef(tx, agent.id, HOST, { lock: true })).not.toBeNull();
      void revokeCredential(prisma, agent.id).then(() => (revokedAt = Date.now()));
      await new Promise((r) => setTimeout(r, 300));
      expect(revokedAt).toBe(0);
      committedAt = Date.now();
    });
    await expect.poll(() => revokedAt).toBeGreaterThan(0);
    expect(revokedAt).toBeGreaterThanOrEqual(committedAt);
  });

  it('版本没有凭据引用时可执行判定为 CREDENTIAL_REVOKED', async () => {
    const dev = await makeDeveloper(prisma);
    const { makePublishedAgent } = await import('./registry-fixtures');
    const { agent } = await makePublishedAgent(prisma, dev.id, { withCredential: false });
    const r = await resolveExecutableVersion(prisma, agent.id);
    expect(!r.ok && r.reason).toBe('CREDENTIAL_REVOKED');
  });
});

describe('09 REQ-004 接口测试按主机解密', () => {
  it('草稿主机有凭据时解密；其他主机 HOST_MISMATCH；撤销后 REVOKED；未配置 MISSING', async () => {
    const { agent } = await setup();
    expect((await resolveForHost(prisma, wrapper, agent.id, HOST)).secret.reveal()).toBe(SECRET);
    await expect(
      resolveForHost(prisma, wrapper, agent.id, 'other.example.com'),
    ).rejects.toMatchObject({
      reason: 'HOST_MISMATCH',
    });
    await revokeCredential(prisma, agent.id);
    await expect(resolveForHost(prisma, wrapper, agent.id, HOST)).rejects.toMatchObject({
      reason: 'REVOKED',
    });
    const dev = await makeDeveloper(prisma);
    const bare = await prisma.agent.create({
      data: { developerId: dev.id, name: 'No Cred', draft: {}, draftStatus: 'CLEAN' },
    });
    await expect(resolveForHost(prisma, wrapper, bare.id, HOST)).rejects.toMatchObject({
      reason: 'MISSING',
    });
  });
});
