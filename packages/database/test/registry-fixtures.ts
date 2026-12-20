import type { PrismaClient } from '../src/generated/prisma/client';
import { seedCapabilities } from '../src/repositories/registry';

let n = 0;

/** 已获批的开发者（用户 + DEVELOPER 角色 + APPROVED 资料）。 */
export async function makeDeveloper(prisma: PrismaClient, approved = true) {
  n += 1;
  const user = await prisma.user.create({
    data: {
      email: `dev${n}-${Date.now()}@example.com`,
      passwordHash: 'x',
      nickname: `dev${n}`,
      roles: approved ? ['USER', 'DEVELOPER'] : ['USER'],
    },
  });
  await prisma.developerProfile.create({
    data: {
      userId: user.id,
      displayName: `Dev ${n} ${Date.now()}`,
      displayNameKey: `dev ${n} ${Date.now()}`,
      contactEmail: user.email,
      serviceIntro: '测试开发者',
      status: approved ? 'APPROVED' : 'PENDING',
    },
  });
  return user;
}

/** 直接写库创建一个已发布的 Agent（版本 1）。 */
export async function makePublishedAgent(
  prisma: PrismaClient,
  developerId: string,
  opts: { visibility?: 'PUBLIC' | 'PRIVATE'; host?: string } = {},
) {
  await seedCapabilities(prisma);
  const host = opts.host ?? 'agent.example.com';
  const agent = await prisma.agent.create({
    data: { developerId, name: 'Fixture Agent', draft: {}, draftStatus: 'CLEAN', status: 'DRAFT' },
  });
  const version = await prisma.agentVersion.create({
    data: {
      agentId: agent.id,
      version: 1,
      snapshot: { name: 'Fixture Agent' },
      protocolVersion: 'marketplace-http-v1',
      executionMode: 'sync',
      visibility: opts.visibility ?? 'PUBLIC',
      priceMode: 'free',
      priceCredits: 0,
      limits: { maxConcurrency: 5, timeoutSeconds: 60 },
      dataPolicy: 'task-input-only',
      endpoint: {
        create: {
          agentId: agent.id,
          executeUrl: `https://${host}/agents/x/tasks`,
          healthUrl: `https://${host}/health`,
          host,
        },
      },
      capabilities: {
        create: [{ capabilityId: 'text.copywrite', inputSchema: {}, outputSchema: {} }],
      },
    },
  });
  await prisma.agent.update({
    where: { id: agent.id },
    data: {
      status: 'PUBLISHED',
      currentVersionId: version.id,
      visibility: opts.visibility ?? 'PUBLIC',
    },
  });
  return { agent, version };
}
