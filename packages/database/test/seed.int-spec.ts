import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../src/client';
import { resetDatabase } from '../src/test-utils/reset';
import { seed } from '../prisma/seed';

const url = process.env.DATABASE_URL_TEST!;
const prisma = createPrismaClient(url);

beforeAll(() => resetDatabase(prisma));
afterAll(() => prisma.$disconnect());

describe('seed', () => {
  it('is idempotent', async () => {
    await seed(url);
    const first = await prisma.meta.count();
    await seed(url);
    expect(await prisma.meta.count()).toBe(first);
    expect(first).toBeGreaterThan(0);
  });
});
