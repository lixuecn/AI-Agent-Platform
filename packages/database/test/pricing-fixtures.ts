import type { PrismaClient } from '../src/generated/prisma/client';

/** 草稿 Agent 上的一个版本（价格版本由触发器按报价自动创建）。 */
export async function pricedVersion(
  prisma: PrismaClient,
  developerId: string,
  credits: number,
  opts: { name?: string } = {},
) {
  const agent = await prisma.agent.create({
    data: { developerId, name: opts.name ?? `Priced ${credits}`, draft: {}, draftStatus: 'CLEAN' },
  });
  const version = await prisma.agentVersion.create({
    data: {
      agentId: agent.id,
      version: 1,
      snapshot: {},
      protocolVersion: 'marketplace-http-v1',
      executionMode: 'sync',
      visibility: 'PUBLIC',
      priceMode: credits > 0 ? 'fixed' : 'free',
      priceCredits: credits,
      limits: {},
      dataPolicy: 'task-input-only',
    },
  });
  return { agentId: agent.id, versionId: version.id, priceVersionId: version.priceVersionId! };
}
