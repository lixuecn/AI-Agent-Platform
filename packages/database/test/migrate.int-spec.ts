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

describe('10 utc_fixup_expiries migration（旧会话时区写入的有效期校正）', () => {
  beforeEach(() => resetDatabase(prisma));

  const sql = readFileSync(
    fileURLToPath(
      new URL(
        '../prisma/migrations/20261221040000_utc_fixup_expiries/migration.sql',
        import.meta.url,
      ),
    ),
    'utf8',
  );
  const statements = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  // 迁移按数据库默认时区执行；这里在事务内模拟默认时区
  const runIn = (tz: string) =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL TimeZone = '${tz}'`);
      for (const s of statements) await tx.$executeRawUnsafe(s);
    });

  async function seed(values: { session: Date; challenge: Date; validUntil: Date | null }) {
    const user = await prisma.user.create({
      data: { email: `tz-${Date.now()}@example.com`, passwordHash: 'x', nickname: 't' },
    });
    const session = await prisma.session.create({
      data: { userId: user.id, tokenHash: `tz-${Date.now()}`, expiresAt: values.session },
    });
    const hv = await prisma.hostVerification.create({
      data: {
        developerId: user.id,
        host: 'example.com',
        method: 'DNS',
        challengeValue: 'c',
        status: values.validUntil ? 'VERIFIED' : 'PENDING',
        expiresAt: values.challenge,
        validUntil: values.validUntil,
        verifiedAt: values.validUntil ? new Date() : null,
      },
    });
    return { sessionId: session.id, hvId: hv.id };
  }
  const read = async (ids: { sessionId: string; hvId: string }) => ({
    session: (await prisma.session.findUniqueOrThrow({ where: { id: ids.sessionId } })).expiresAt,
    hv: await prisma.hostVerification.findUniqueOrThrow({ where: { id: ids.hvId } }),
  });

  it('America/Los_Angeles：按每行时间点减去偏移（冬季 8 小时、夏季 7 小时），已过期的会话与验证不会重新有效', async () => {
    const hour = 3600_000;
    // 旧客户端写入的值比真实时间晚 8 小时：真实已过期 1 小时，读回却还剩 7 小时
    const revived = new Date(Date.now() - hour + 8 * hour);
    const ids = await seed({
      session: revived,
      challenge: new Date('2027-01-15T20:30:00Z'), // 冬季：真实 12:30Z
      validUntil: new Date('2027-07-15T19:30:00Z'), // 夏季：真实 12:30Z
    });
    await runIn('America/Los_Angeles');
    const after = await read(ids);
    // 当前日期在冬季（PST）时偏移 8 小时；夏季（PDT）则为 7 小时，两种情况都已过期
    expect(after.session.getTime()).toBeLessThan(Date.now());
    expect(after.hv.expiresAt.toISOString()).toBe('2027-01-15T12:30:00.000Z');
    expect(after.hv.validUntil?.toISOString()).toBe('2027-07-15T12:30:00.000Z');
  });

  it('UTC 数据库不改变任何数据；东八区等偏移为负的时区不会延长有效期', async () => {
    const values = {
      session: new Date('2027-03-01T00:00:00Z'),
      challenge: new Date('2027-03-02T00:00:00Z'),
      validUntil: null,
    };
    const ids = await seed(values);
    await runIn('UTC');
    await runIn('Asia/Shanghai');
    const after = await read(ids);
    expect(after.session.toISOString()).toBe(values.session.toISOString());
    expect(after.hv.expiresAt.toISOString()).toBe(values.challenge.toISOString());
    expect(after.hv.validUntil).toBeNull();
  });
});
