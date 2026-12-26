import { Redis } from 'ioredis';
import { createPrismaClient, type PrismaClient, registry } from '@agent-studio/database';
import { assertIsolatedRedis } from '../../../vitest.env.mjs';

export const prisma = createPrismaClient(process.env.DATABASE_URL_TEST!);
export const redis = new Redis(
  assertIsolatedRedis(process.env.REDIS_URL_TEST, process.env.REDIS_URL),
  {
    maxRetriesPerRequest: 1,
  },
);

let n = 0;

/** 已获批开发者 + 已发布 Agent（版本 1，附带有效凭据，可通过 07 可执行判定）。 */
export async function publishedAgent(
  db: PrismaClient,
  opts: { healthUrl?: string; maxConcurrency?: number; capabilityId?: string } = {},
) {
  n += 1;
  await registry.seedCapabilities(db);
  const user = await db.user.create({
    data: {
      email: `gov${n}-${Date.now()}@example.com`,
      passwordHash: 'x',
      nickname: `gov${n}`,
      roles: ['USER', 'DEVELOPER'],
    },
  });
  await db.developerProfile.create({
    data: {
      userId: user.id,
      displayName: `Gov ${n} ${Date.now()}`,
      displayNameKey: `gov ${n} ${Date.now()}`,
      contactEmail: user.email,
      serviceIntro: '测试',
      status: 'APPROVED',
    },
  });
  const healthUrl = opts.healthUrl ?? 'https://agent.example.com/health';
  const host = new URL(healthUrl).hostname;
  const agent = await db.agent.create({
    data: { developerId: user.id, name: `Gov ${n}`, draft: {}, draftStatus: 'CLEAN' },
  });
  const credential = await db.agentCredential.create({
    data: {
      agentId: agent.id,
      developerId: user.id,
      maskedTail: 'test',
      versions: {
        create: {
          version: 1,
          host,
          ciphertext: new Uint8Array([1]),
          iv: new Uint8Array(12),
          authTag: new Uint8Array(16),
          wrappedKey: new Uint8Array(60),
          keyVersion: 1,
          maskedTail: 'test',
        },
      },
    },
  });
  const version = await db.agentVersion.create({
    data: {
      agentId: agent.id,
      version: 1,
      snapshot: {},
      protocolVersion: 'marketplace-http-v1',
      executionMode: 'sync',
      visibility: 'PUBLIC',
      priceMode: 'free',
      priceCredits: 0,
      limits: { maxConcurrency: opts.maxConcurrency ?? 5, timeoutSeconds: 60 },
      dataPolicy: 'task-input-only',
      credentialRef: credential.id,
      // 21：匹配测试需要声明能力（只能与版本同事务写入）
      ...(opts.capabilityId
        ? {
            capabilities: {
              create: [
                {
                  capabilityId: opts.capabilityId,
                  inputSchema: { type: 'object' },
                  outputSchema: { type: 'object' },
                },
              ],
            },
          }
        : {}),
      endpoint: {
        create: {
          agentId: agent.id,
          executeUrl: healthUrl.replace(/\/health$/, '/run'),
          healthUrl,
          host,
        },
      },
    },
  });
  await db.agent.update({
    where: { id: agent.id },
    data: { status: 'PUBLISHED', currentVersionId: version.id, visibility: 'PUBLIC' },
  });
  return { agentId: agent.id, versionId: version.id, developerId: user.id };
}
