import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../src/client';
import { openAccount } from '../src/repositories/credits';

/** 创建用户并开户，返回 userId。 */
export async function makeUser(prisma: PrismaClient, grant = 0): Promise<string> {
  const user = await prisma.user.create({
    data: { email: `${randomUUID()}@test.local`, passwordHash: 'x', nickname: 'u' },
  });
  await openAccount(prisma, user.id, grant);
  return user.id;
}

export async function balance(prisma: PrismaClient, userId: string) {
  return prisma.creditAccount.findUniqueOrThrow({
    where: { userId },
    select: { available: true, held: true },
  });
}

/** 13 之后冻结的 jobId/quoteId 有外键：创建最小的报价与任务行，返回可用于冻结关联的 ID。 */
export async function makeJobRefs(prisma: PrismaClient, ownerId: string) {
  const quote = await prisma.quote.create({
    data: {
      ownerId,
      title: 't',
      description: 'd',
      mode: 'AGENT',
      input: {},
      inputDigest: 'x',
      budgetCredits: 1000,
      serviceCredits: 0,
      platformFee: 0,
      total: 0,
      feeRuleVersion: 1,
      dataRecipients: [],
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  const job = await prisma.job.create({
    data: {
      ownerId,
      title: 't',
      description: 'd',
      mode: 'AGENT',
      input: {},
      budgetCredits: 1000,
      quoteId: quote.id,
    },
  });
  return { jobId: job.id, quoteId: quote.id };
}
