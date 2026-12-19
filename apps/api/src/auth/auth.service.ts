import { randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import {
  type ChangePasswordInput,
  ErrorCode,
  type LoginInput,
  type RegisterInput,
  type ResetPasswordInput,
} from '@agent-studio/contracts';
import { credits } from '@agent-studio/database';
import { AuditService } from '../audit/audit.service.js';
import { AppException } from '../common/errors/app-exception.js';
import { RateLimiter, rateKey } from '../common/rate-limiter.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { MailService } from '../mail/mail.service.js';
import type { AuthUser } from './auth.types.js';
import { PasswordService } from './password.service.js';
import { hashToken, SessionService } from './session.service.js';

/** 限流阈值（02 REQ-001、REQ-002.01、REQ-003.01）。 */
export const LIMITS = {
  registerPerIpPerHour: 10,
  loginFailures: 5,
  loginWindowSeconds: 15 * 60,
  forgotPerEmailPerHour: 3,
} as const;

const RESET_TOKEN_TTL_MS = 30 * 60 * 1000;

export interface ClientMeta {
  ip?: string;
  userAgent?: string;
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

function rateLimited(retryAfterSeconds: number): AppException {
  return new AppException(
    ErrorCode.RATE_LIMITED,
    `操作过于频繁，请 ${Math.ceil(retryAfterSeconds / 60)} 分钟后再试`,
  );
}

@Injectable()
export class AuthService implements OnApplicationShutdown {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly limiter: RateLimiter,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async register(input: RegisterInput & { email: string }, meta: ClientMeta) {
    const ipKey = rateKey('register:ip', meta.ip ?? 'unknown');
    const { count, ttlSeconds } = await this.limiter.hit(ipKey, 60 * 60);
    if (count > LIMITS.registerPerIpPerHour) throw rateLimited(ttlSeconds);

    const passwordHash = await this.passwords.hash(input.password);
    const nickname = input.nickname?.trim() || input.email.split('@')[0]!.slice(0, 32);
    try {
      // 03 REQ-001：注册与开户（含赠送）同一事务，开户失败则注册整体回滚
      const user = await this.prisma.client.$transaction(async (tx) => {
        const created = await tx.user.create({
          data: { email: input.email, passwordHash, nickname, roles: ['USER', 'DEVELOPER'] },
        });
        await credits.openAccount(tx, created.id, this.env.CREDITS_SIGNUP_GRANT);
        return created;
      });
      const session = (await this.sessions.create(user.id, meta))!;
      return { user, session };
    } catch (err) {
      if (isUniqueViolation(err)) throw new AppException(ErrorCode.EMAIL_TAKEN, '该邮箱已注册');
      throw err;
    }
  }

  async login(input: LoginInput & { email: string }, meta: ClientMeta) {
    const emailKey = rateKey('login:email', input.email);
    const ipKey = rateKey('login:ip', meta.ip ?? 'unknown');
    // 先原子地预占一次尝试（按失败计），并发请求也无法突破上限；成功后退还
    const [byEmail, byIp] = await Promise.all([
      this.limiter.hit(emailKey, LIMITS.loginWindowSeconds),
      this.limiter.hit(ipKey, LIMITS.loginWindowSeconds),
    ]);
    if (byEmail.count > LIMITS.loginFailures || byIp.count > LIMITS.loginFailures) {
      throw rateLimited(Math.max(byEmail.ttlSeconds, byIp.ttlSeconds));
    }

    const user = await this.prisma.client.user.findUnique({ where: { email: input.email } });
    // 不存在的邮箱也做一次校验（假哈希），耗时与错误密码接近
    const ok = await this.passwords.verify(user?.passwordHash, input.password);
    if (!user || !ok) throw new AppException(ErrorCode.INVALID_CREDENTIALS, '邮箱或密码错误');
    if (user.status !== 'ACTIVE')
      throw new AppException(ErrorCode.ACCOUNT_DISABLED, '账户已停用，请联系管理员');

    // 锁住用户行重新核对：校验期间密码被重置或账户被停用则不发会话
    const session = await this.sessions.create(user.id, meta, user.passwordHash);
    if (!session) throw new AppException(ErrorCode.INVALID_CREDENTIALS, '邮箱或密码错误');
    await Promise.all([this.limiter.reset(emailKey), this.limiter.refund(ipKey)]);
    return { user, session };
  }

  logout(token: string | undefined): Promise<void> {
    return token ? this.sessions.revokeByToken(token) : Promise.resolve();
  }

  private readonly background = new Set<Promise<void>>();

  /**
   * 申请重置：查库、限流、写令牌、发邮件全部在后台执行，接口立即返回 202。
   * 账户存在与否的处理耗时不同（SMTP 尤其明显），同步等待会通过响应时间泄露邮箱是否注册。
   */
  requestPasswordReset(email: string): void {
    const task = this.forgotPassword(email)
      .catch((err: unknown) => this.logger.error({ err }, 'password reset request failed'))
      .finally(() => this.background.delete(task));
    this.background.add(task);
  }

  async onApplicationShutdown(): Promise<void> {
    await this.drainBackground();
  }

  /** 等待后台任务完成（测试与优雅关闭使用）。 */
  async drainBackground(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  /** 无论邮箱是否存在都返回成功；存在且 ACTIVE 时发重置邮件，同一邮箱每小时最多 3 封。 */
  async forgotPassword(email: string): Promise<void> {
    const user = await this.prisma.client.user.findUnique({ where: { email } });
    if (!user || user.status !== 'ACTIVE') return;
    const { count } = await this.limiter.hit(rateKey('forgot:email', email), 60 * 60);
    if (count > LIMITS.forgotPerEmailPerHour) {
      this.logger.warn(`password reset mail limit reached for user ${user.id}`);
      return;
    }
    const token = randomBytes(32).toString('base64url');
    await this.prisma.client.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
      },
    });
    const link = `${this.env.WEB_BASE_URL.replace(/\/$/, '')}/reset-password?token=${encodeURIComponent(token)}`;
    await this.mail.send({
      to: user.email,
      subject: 'Agent Studio 密码重置',
      text: `你好 ${user.nickname}：\n\n请在 30 分钟内打开以下链接重置密码：\n${link}\n\n如果不是你本人操作，请忽略这封邮件。`,
    });
  }

  /** 令牌有效时更新密码、作废该用户全部未使用令牌、撤销全部会话，并写审计。 */
  async resetPassword(input: ResetPasswordInput): Promise<void> {
    const tokenHash = hashToken(input.token);
    const record = await this.prisma.client.passwordResetToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
    const invalid = () =>
      new AppException(ErrorCode.RESET_TOKEN_INVALID, '重置链接无效或已过期，请重新申请');
    if (
      !record ||
      record.usedAt ||
      record.expiresAt.getTime() <= Date.now() ||
      record.user.status !== 'ACTIVE'
    ) {
      throw invalid();
    }
    const passwordHash = await this.passwords.hash(input.newPassword);
    await this.prisma.client.$transaction(async (tx) => {
      // 条件更新防并发重复使用
      const claimed = await tx.passwordResetToken.updateMany({
        where: { id: record.id, usedAt: null },
        data: { usedAt: new Date() },
      });
      if (claimed.count !== 1) throw invalid();
      await tx.passwordResetToken.updateMany({
        where: { userId: record.userId, usedAt: null },
        data: { usedAt: new Date() },
      });
      await tx.user.update({ where: { id: record.userId }, data: { passwordHash } });
      const revoked = await this.sessions.revokeAll(record.userId, { tx });
      await this.audit.record(
        {
          actorId: record.userId,
          action: 'user.password_reset',
          resourceType: 'user',
          resourceId: record.userId,
          metadata: { revokedSessions: revoked },
        },
        tx,
      );
    });
  }

  /** 修改密码：校验当前密码，成功后撤销除当前会话外的全部会话。 */
  async changePassword(user: AuthUser, input: ChangePasswordInput): Promise<void> {
    const record = await this.prisma.client.user.findUniqueOrThrow({ where: { id: user.id } });
    if (!(await this.passwords.verify(record.passwordHash, input.currentPassword))) {
      throw new AppException(ErrorCode.INVALID_CURRENT_PASSWORD, '当前密码不正确');
    }
    const passwordHash = await this.passwords.hash(input.newPassword);
    await this.prisma.client.$transaction(async (tx) => {
      // 条件更新：校验后若密码已被重置或修改（并发），不覆盖更新的密码
      const { count } = await tx.user.updateMany({
        where: { id: user.id, passwordHash: record.passwordHash },
        data: { passwordHash },
      });
      if (count === 0) throw new AppException(ErrorCode.INVALID_CURRENT_PASSWORD, '当前密码不正确');
      const revoked = await this.sessions.revokeAll(user.id, {
        exceptSessionId: user.sessionId,
        tx,
      });
      await this.audit.record(
        {
          actorId: user.id,
          action: 'user.password_change',
          resourceType: 'user',
          resourceId: user.id,
          metadata: { revokedSessions: revoked },
        },
        tx,
      );
    });
  }
}
