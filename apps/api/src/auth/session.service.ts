import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { Prisma } from '@agent-studio/database';
import { PrismaService } from '../infra/prisma.service.js';
import type { AuthUser } from './auth.types.js';

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 剩余不足 1 天且有请求时续期。 */
export const SESSION_RENEW_THRESHOLD_MS = 24 * 60 * 60 * 1000;
/** lastSeenAt 最多每 5 分钟写一次。 */
const LAST_SEEN_THROTTLE_MS = 5 * 60 * 1000;

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface ResolvedSession {
  user: AuthUser;
  /** 本次请求触发续期时返回新的过期时间，由守卫重设 Cookie。 */
  renewedUntil?: Date;
}

type SessionClient = Pick<Prisma.TransactionClient, 'session'>;

/** 服务端会话（02 DES-002）：Cookie 存 32 字节随机 token，库中只存 sha256。 */
@Injectable()
export class SessionService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 创建会话。传 expectedPasswordHash 时在事务中锁住用户行并重新核对密码哈希与状态：
   * 与重置/修改密码、停用账户（它们会更新用户行并撤销会话）串行化，
   * 避免“旧密码校验通过后、会话创建前密码被重置”时仍拿到有效会话。
   */
  async create(
    userId: string,
    meta: { ip?: string; userAgent?: string },
    expectedPasswordHash?: string,
  ): Promise<{ token: string; expiresAt: Date } | null> {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    const data = {
      userId,
      tokenHash: hashToken(token),
      expiresAt,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent?.slice(0, 512) ?? null,
    };
    if (expectedPasswordHash === undefined) {
      await this.prisma.client.session.create({ data });
      return { token, expiresAt };
    }
    const created = await this.prisma.client.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ password_hash: string; status: string }[]>`
        SELECT password_hash, status::text AS status FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
      const row = rows[0];
      if (!row || row.password_hash !== expectedPasswordHash || row.status !== 'ACTIVE')
        return false;
      await tx.session.create({ data });
      return true;
    });
    return created ? { token, expiresAt } : null;
  }

  /** 解析 token：会话未过期且用户为 ACTIVE 时返回用户；否则返回 null。 */
  async resolve(token: string): Promise<ResolvedSession | null> {
    const session = await this.prisma.client.session.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { user: true },
    });
    const now = Date.now();
    if (!session || session.expiresAt.getTime() <= now || session.user.status !== 'ACTIVE')
      return null;

    const data: { lastSeenAt?: Date; expiresAt?: Date } = {};
    if (now - session.lastSeenAt.getTime() >= LAST_SEEN_THROTTLE_MS)
      data.lastSeenAt = new Date(now);
    let renewedUntil: Date | undefined;
    if (session.expiresAt.getTime() - now < SESSION_RENEW_THRESHOLD_MS) {
      renewedUntil = new Date(now + SESSION_TTL_MS);
      data.expiresAt = renewedUntil;
      data.lastSeenAt = new Date(now);
    }
    if (Object.keys(data).length > 0) {
      await this.prisma.client.session
        .update({ where: { id: session.id }, data })
        .catch(() => undefined);
    }

    const { user } = session;
    return {
      user: {
        id: user.id,
        email: user.email,
        nickname: user.nickname,
        avatarKey: user.avatarKey,
        roles: user.roles,
        status: user.status,
        createdAt: user.createdAt,
        sessionId: session.id,
      },
      renewedUntil,
    };
  }

  async revokeByToken(token: string): Promise<void> {
    await this.prisma.client.session.deleteMany({ where: { tokenHash: hashToken(token) } });
  }

  /** 撤销用户全部会话，可保留当前会话。 */
  async revokeAll(
    userId: string,
    options: { exceptSessionId?: string; tx?: SessionClient } = {},
  ): Promise<number> {
    const client = options.tx ?? this.prisma.client;
    const result = await client.session.deleteMany({
      where: {
        userId,
        ...(options.exceptSessionId ? { id: { not: options.exceptSessionId } } : {}),
      },
    });
    return result.count;
  }
}
