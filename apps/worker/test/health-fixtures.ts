import { type PrismaClient, registry } from '@agent-studio/database';

/** 已发布、带健康地址的 Agent（10 健康探测测试用）。 */
export async function publishedAgent(prisma: PrismaClient, base: string, healthUrl: string) {
  await registry.seedCapabilities(prisma);
  const user = await prisma.user.create({
    data: {
      email: `w-${Date.now()}@example.com`,
      passwordHash: 'x',
      nickname: 'w',
      roles: ['USER', 'DEVELOPER'],
    },
  });
  const agent = await prisma.agent.create({
    data: { developerId: user.id, name: 'W', draft: {}, draftStatus: 'CLEAN' },
  });
  const version = await prisma.agentVersion.create({
    data: {
      agentId: agent.id,
      version: 1,
      snapshot: {},
      protocolVersion: 'marketplace-http-v1',
      executionMode: 'sync',
      visibility: 'PUBLIC',
      priceMode: 'free',
      priceCredits: 0,
      limits: { maxConcurrency: 1 },
      dataPolicy: 'task-input-only',
      endpoint: {
        create: { agentId: agent.id, executeUrl: `${base}/run`, healthUrl, host: '127.0.0.1' },
      },
    },
  });
  await prisma.agent.update({
    where: { id: agent.id },
    data: { status: 'PUBLISHED', currentVersionId: version.id, visibility: 'PUBLIC' },
  });
  return agent.id;
}
