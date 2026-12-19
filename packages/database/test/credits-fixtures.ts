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
