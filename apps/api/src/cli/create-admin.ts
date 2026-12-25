import { parseArgs } from 'node:util';
import { hash } from '@node-rs/argon2';
import { emailSchema, passwordSchema } from '@agent-studio/contracts';
import { createPrismaClient, credits, type PrismaClient } from '@agent-studio/database';
import { ZodError } from 'zod';

/**
 * 创建管理员（02 REQ-005.01：管理员不能通过注册获得）。
 * 用法：pnpm --filter @agent-studio/api admin:create --email a@b.com --password Secret123 [--nickname 管理员]
 * 生产容器内建议用环境变量 ADMIN_PASSWORD 传入密码，避免出现在命令行与 shell 历史中（19 CR B-I05）。
 *
 * 邮箱已存在时默认拒绝：注册不验证邮箱归属，该邮箱可能被他人抢注，直接提权会把管理员交给对方。
 * 确认账号归属后可加 --promote-existing：追加 ADMIN、改为本次指定的密码，并撤销该账号全部会话。
 */
export class AdminExistsError extends Error {
  constructor() {
    super(
      '该邮箱已注册。确认账号归属后使用 --promote-existing 提升为管理员（会重置密码并撤销其全部会话）',
    );
    this.name = 'AdminExistsError';
  }
}

export async function createAdmin(
  prisma: PrismaClient,
  input: { email: string; password: string; nickname?: string; promoteExisting?: boolean },
): Promise<{ id: string; created: boolean }> {
  const email = emailSchema.parse(input.email);
  const password = passwordSchema.parse(input.password);
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    if (!input.promoteExisting) throw new AdminExistsError();
    const passwordHash = await hash(password);
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: existing.id }, data: { passwordHash } });
      // 在数据库当前角色上原子追加 ADMIN：不写回事务前读到的角色数组，
      // 以免覆盖期间并发发生的开发者审核通过或撤销（06）
      await tx.$executeRaw`
        UPDATE users SET roles = array_append(roles, 'ADMIN'::"Role"), updated_at = now()
        WHERE id = ${existing.id}::uuid AND NOT ('ADMIN'::"Role" = ANY(roles))`;
      await credits.openAccount(tx, existing.id, 0);
      const revoked = await tx.session.deleteMany({ where: { userId: existing.id } });
      // 提权前签发的重置链接一并作废，否则持有旧链接的人可重置管理员密码
      await tx.passwordResetToken.updateMany({
        where: { userId: existing.id, usedAt: null },
        data: { usedAt: new Date() },
      });
      await tx.auditLog.create({
        data: {
          actorId: null,
          action: 'user.grant_admin',
          resourceType: 'user',
          resourceId: existing.id,
          metadata: { via: 'cli', revokedSessions: revoked.count },
        },
      });
    });
    return { id: existing.id, created: false };
  }
  const passwordHash = await hash(password);
  // 03：管理员同样开积分账户（不发注册赠送，需要时由管理员调整）
  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: {
        email,
        passwordHash,
        nickname: input.nickname?.trim().slice(0, 32) || '管理员',
        roles: ['USER', 'ADMIN'],
      },
    });
    await credits.openAccount(tx, created.id, 0);
    await tx.auditLog.create({
      data: {
        actorId: null,
        action: 'user.create_admin',
        resourceType: 'user',
        resourceId: created.id,
        metadata: { via: 'cli' },
      },
    });
    return created;
  });
  return { id: user.id, created: true };
}

async function main(): Promise<void> {
  // pnpm 10 会把 `--` 原样传进来，跳过它；带不带 `--` 都能用
  const argv = process.argv.slice(2);
  const { values } = parseArgs({
    args: argv[0] === '--' ? argv.slice(1) : argv,
    options: {
      email: { type: 'string' },
      password: { type: 'string' },
      nickname: { type: 'string' },
      'promote-existing': { type: 'boolean', default: false },
    },
  });
  const password = values.password ?? process.env.ADMIN_PASSWORD;
  if (!values.email || !password) {
    console.error(
      '用法：admin:create -- --email <邮箱> (--password <密码> | 环境变量 ADMIN_PASSWORD) [--nickname <昵称>] [--promote-existing]',
    );
    process.exit(1);
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL 未设置');
    process.exit(1);
  }
  const prisma = createPrismaClient(url);
  try {
    const result = await createAdmin(prisma, {
      email: values.email,
      password,
      nickname: values.nickname,
      promoteExisting: values['promote-existing'],
    });
    console.log(
      result.created
        ? `已创建管理员 ${result.id}`
        : `已将现有用户 ${result.id} 提升为管理员（密码已重置，原会话已撤销）`,
    );
  } catch (err) {
    const reason =
      err instanceof ZodError
        ? err.issues.map((i) => i.message).join('；')
        : (err as Error).message;
    console.error(`创建失败：${reason}`);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) void main();
