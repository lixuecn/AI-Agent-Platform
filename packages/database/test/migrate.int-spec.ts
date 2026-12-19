import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../src/client';
import { resetDatabase } from '../src/test-utils/reset';

const prisma = createPrismaClient(process.env.DATABASE_URL_TEST!);
afterAll(() => prisma.$disconnect());

describe('migrations', () => {
  it('creates all expected tables', async () => {
    const rows = await prisma.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = current_schema()`;
    const names = rows.map((r) => r.tablename);
    for (const t of ['_meta', 'users', 'sessions', 'password_reset_tokens', 'audit_logs']) {
      expect(names).toContain(t);
    }
  });
});

describe('02 auth constraints', () => {
  beforeEach(() => resetDatabase(prisma));

  it('enforces unique email and default roles/status', async () => {
    const user = await prisma.user.create({
      data: { email: 'a@example.com', passwordHash: 'x', nickname: 'a' },
    });
    expect(user.roles).toEqual(['USER', 'DEVELOPER']);
    expect(user.status).toBe('ACTIVE');
    await expect(
      prisma.user.create({ data: { email: 'a@example.com', passwordHash: 'y', nickname: 'b' } }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('enforces unique session token hash and cascades on user delete', async () => {
    const user = await prisma.user.create({
      data: { email: 'b@example.com', passwordHash: 'x', nickname: 'b' },
    });
    const expiresAt = new Date(Date.now() + 60_000);
    await prisma.session.create({ data: { userId: user.id, tokenHash: 'h1', expiresAt } });
    await expect(
      prisma.session.create({ data: { userId: user.id, tokenHash: 'h1', expiresAt } }),
    ).rejects.toMatchObject({
      code: 'P2002',
    });
    await prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash: 'r1', expiresAt },
    });
    await prisma.user.delete({ where: { id: user.id } });
    expect(await prisma.session.count()).toBe(0);
    expect(await prisma.passwordResetToken.count()).toBe(0);
  });
});
