import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
    expect(user.roles).toEqual(['USER']);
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

describe('02 roles_default_user migration', () => {
  beforeEach(() => resetDatabase(prisma));

  const sql = readFileSync(
    fileURLToPath(
      new URL(
        '../prisma/migrations/20261219140000_roles_default_user/migration.sql',
        import.meta.url,
      ),
    ),
    'utf8',
  );
  // 去掉注释后按语句执行（Prisma 的 $executeRawUnsafe 一次只能执行一条语句）
  const statements = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  const runMigration = async () => {
    for (const s of statements) await prisma.$executeRawUnsafe(s);
  };

  it('removes DEVELOPER from legacy users, keeps other roles, and is idempotent', async () => {
    const legacy = await prisma.user.create({
      data: {
        email: 'legacy@example.com',
        passwordHash: 'x',
        nickname: 'l',
        roles: ['USER', 'DEVELOPER'],
      },
    });
    const admin = await prisma.user.create({
      data: {
        email: 'admin@example.com',
        passwordHash: 'x',
        nickname: 'a',
        roles: ['USER', 'DEVELOPER', 'ADMIN'],
      },
    });
    const plain = await prisma.user.create({
      data: { email: 'plain@example.com', passwordHash: 'x', nickname: 'p', roles: ['USER'] },
    });

    for (let i = 0; i < 2; i++) {
      await runMigration();
      const roles = async (id: string) =>
        (await prisma.user.findUniqueOrThrow({ where: { id } })).roles;
      expect(await roles(legacy.id)).toEqual(['USER']);
      expect(await roles(admin.id)).toEqual(['USER', 'ADMIN']);
      expect(await roles(plain.id)).toEqual(['USER']);
    }
  });
});
