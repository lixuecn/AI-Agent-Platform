import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  ErrorCode,
  normalizeHostname,
  type OwnershipView,
  VERIFICATION_CHALLENGE_TTL_HOURS,
  VERIFICATION_VALID_DAYS,
  VERIFICATION_VALUE_PREFIX,
  type VerificationChallengeView,
  type VerificationMethod,
  verificationFileUrl,
  verificationRecordName,
} from '@agent-studio/contracts';
import type { Db, TransactionClient } from '@agent-studio/database';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { assertAccessible } from '../auth/ownership.js';
import { AppException } from '../common/errors/app-exception.js';
import { RateLimiter, rateKey } from '../common/rate-limiter.js';
import { PrismaService } from '../infra/prisma.service.js';
import { OwnershipProbe, ProbeError } from './ownership-probe.js';

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
/** 每个开发者每小时最多生成挑战、触发检查的次数（检查会发起外部 DNS/HTTP 请求）。 */
const CREATE_LIMIT_PER_HOUR = 20;
const CHECK_LIMIT_PER_HOUR = 30;

export type OwnershipState = 'VERIFIED' | 'EXPIRED' | 'NONE';

type VerificationRow = {
  method: 'DNS' | 'HTTP';
  host: string;
  challengeValue: string;
  expiresAt: Date;
  lastCheckedAt: Date | null;
  lastError: string | null;
};

/** 归属验证与凭据绑定使用的规范化主机名（小写、punycode、去掉末尾点与端口）；无法解析返回 null。 */
export const hostnameOf = normalizeHostname;

/** 按“开发者 + 主机”串行化挑战的生成与验证写入（事务级 advisory lock）。 */
async function lockHost(tx: TransactionClient, developerId: string, host: string) {
  const key = `host-verification:${developerId}:${host}`;
  await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))) AS l`;
}

const toMethod = (m: 'DNS' | 'HTTP'): VerificationMethod => (m === 'DNS' ? 'dns' : 'http');

/**
 * 域名归属验证（08 REQ-001）。验证结果绑定“开发者 + 主机名”，通过后 180 天内该开发者的所有服务复用；
 * 只有主机名变化时原验证才不适用（2026-12-20 用户决定：按主机判定，路径与协议变化不要求重新验证）。
 * 不同开发者对同一主机各自验证、互不复用，审核时提示多方声明。
 */
@Injectable()
export class VerificationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly probe: OwnershipProbe,
    private readonly limiter: RateLimiter,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  private async ownedAgent(user: Pick<AuthUser, 'id' | 'roles'>, agentId: string) {
    const agent = await this.db.agent.findUnique({ where: { id: agentId } });
    return assertAccessible(agent ? { ...agent, ownerId: agent.developerId } : null, user);
  }

  private hostOf(agent: { draft: unknown }): string | null {
    return hostnameOf((agent.draft as { executeUrl?: unknown } | null)?.executeUrl);
  }

  private async rateLimit(scope: string, userId: string, max: number) {
    const { count, ttlSeconds } = await this.limiter.hit(rateKey(scope, userId), 3600);
    if (count > max)
      throw new AppException(
        ErrorCode.RATE_LIMITED,
        `操作过于频繁，请 ${Math.ceil(ttlSeconds / 60)} 分钟后再试`,
      );
  }

  /** 开发者 + 主机的当前验证状态（供 07 提交审核前置条件使用）。 */
  async ownershipState(
    developerId: string,
    host: string,
    { db = this.db, now = new Date() }: { db?: Db; now?: Date } = {},
  ): Promise<OwnershipState> {
    const latest = await db.hostVerification.findFirst({
      where: { developerId, host, status: 'VERIFIED' },
      orderBy: { verifiedAt: 'desc' },
    });
    if (!latest) return 'NONE';
    return latest.validUntil! > now ? 'VERIFIED' : 'EXPIRED';
  }

  /** 同一主机在有效期内被其他开发者验证的人数（审核时提示多方声明）。 */
  async otherClaims(host: string, developerId: string): Promise<number> {
    const rows = await this.db.hostVerification.findMany({
      where: {
        host,
        status: 'VERIFIED',
        validUntil: { gt: new Date() },
        developerId: { not: developerId },
      },
      select: { developerId: true },
      distinct: ['developerId'],
    });
    return rows.length;
  }

  private challengeView(row: VerificationRow): VerificationChallengeView {
    return {
      method: toMethod(row.method),
      recordName: row.method === 'DNS' ? verificationRecordName(row.host) : null,
      fileUrl: row.method === 'HTTP' ? verificationFileUrl(row.host) : null,
      value: row.challengeValue,
      expiresAt: row.expiresAt.toISOString(),
      lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
      lastError: row.lastError,
    };
  }

  private async view(developerId: string, host: string | null): Promise<OwnershipView> {
    if (!host)
      return {
        host: null,
        status: 'NONE',
        method: null,
        verifiedAt: null,
        validUntil: null,
        challenge: null,
      };
    const now = new Date();
    const [verified, pending] = await Promise.all([
      this.db.hostVerification.findFirst({
        where: { developerId, host, status: 'VERIFIED' },
        orderBy: { verifiedAt: 'desc' },
      }),
      this.db.hostVerification.findFirst({
        where: { developerId, host, status: 'PENDING', expiresAt: { gt: now } },
        orderBy: { createdAt: 'desc' },
      }),
    ]);
    return {
      host,
      status: !verified ? 'NONE' : verified.validUntil! > now ? 'VERIFIED' : 'EXPIRED',
      method: verified ? toMethod(verified.method) : null,
      verifiedAt: verified?.verifiedAt?.toISOString() ?? null,
      validUntil: verified?.validUntil?.toISOString() ?? null,
      challenge: pending ? this.challengeView(pending) : null,
    };
  }

  async status(user: AuthUser, agentId: string): Promise<OwnershipView> {
    const agent = await this.ownedAgent(user, agentId);
    return this.view(agent.developerId, this.hostOf(agent));
  }

  /** REQ-001.01 生成挑战：≥ 32 字节随机数，72 小时有效。 */
  async createChallenge(
    user: AuthUser,
    agentId: string,
    method: VerificationMethod,
  ): Promise<OwnershipView> {
    const agent = await this.ownedAgent(user, agentId);
    const host = this.hostOf(agent);
    if (!host)
      throw new AppException(ErrorCode.VALIDATION_FAILED, '请先在配置中填写执行地址', [
        { path: 'executeUrl', message: '请先填写执行地址' },
      ]);
    await this.rateLimit('verify-create', user.id, CREATE_LIMIT_PER_HOUR);
    const value = VERIFICATION_VALUE_PREFIX + randomBytes(32).toString('base64url');
    await this.db.$transaction(async (tx) => {
      // 按“开发者 + 主机”串行化：并发生成时后者一定能看到并作废前者，始终只有一个有效挑战
      await lockHost(tx, agent.developerId, host);
      // 重新生成后旧挑战立即失效：只认最新的验证值
      await tx.hostVerification.updateMany({
        where: {
          developerId: agent.developerId,
          host,
          status: 'PENDING',
          expiresAt: { gt: new Date() },
        },
        data: { expiresAt: new Date() },
      });
      const row = await tx.hostVerification.create({
        data: {
          developerId: agent.developerId,
          agentId,
          host,
          method: method === 'dns' ? 'DNS' : 'HTTP',
          challengeValue: value,
          expiresAt: new Date(Date.now() + VERIFICATION_CHALLENGE_TTL_HOURS * HOUR_MS),
        },
      });
      await this.audit.record(
        {
          actorId: user.id,
          action: 'host_verification.create',
          resourceType: 'host_verification',
          resourceId: row.id,
          metadata: { agentId, host, method },
        },
        tx,
      );
    });
    return this.view(agent.developerId, host);
  }

  /** REQ-001.02 执行验证：取该开发者在此主机上最新的挑战，按方式探测并比对内容。 */
  async check(user: AuthUser, agentId: string): Promise<OwnershipView> {
    const agent = await this.ownedAgent(user, agentId);
    const host = this.hostOf(agent);
    if (!host) throw new AppException(ErrorCode.VALIDATION_FAILED, '请先在配置中填写执行地址');
    // 与页面展示一致：只取未过期的挑战（重新生成后作废的旧挑战已过期，不会被选中）
    const pending = await this.db.hostVerification.findFirst({
      where: {
        developerId: agent.developerId,
        host,
        status: 'PENDING',
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!pending) {
      const any = await this.db.hostVerification.count({
        where: { developerId: agent.developerId, host, status: 'PENDING' },
      });
      if (any > 0)
        throw new AppException(ErrorCode.CHALLENGE_EXPIRED, '验证挑战已过期，请重新生成');
      throw new AppException(ErrorCode.CONFLICT, '请先生成验证挑战');
    }
    await this.rateLimit('verify-check', user.id, CHECK_LIMIT_PER_HOUR);

    const where =
      pending.method === 'DNS' ? verificationRecordName(host) : verificationFileUrl(host);
    let failure: string | null = null;
    try {
      if (pending.method === 'DNS') {
        const values = await this.probe.txtRecords(where);
        if (!values.some((v) => v.trim() === pending.challengeValue))
          failure = `未在 ${where} 找到匹配的 TXT 记录`;
      } else {
        const body = await this.probe.challengeFile(where);
        if (body !== pending.challengeValue) failure = '挑战文件内容与验证值不一致';
      }
    } catch (err) {
      failure = err instanceof ProbeError ? err.message : '验证检查失败，请稍后重试';
    }

    const now = new Date();
    if (failure) {
      await this.db.hostVerification.update({
        where: { id: pending.id },
        data: { lastCheckedAt: now, lastError: failure },
      });
      throw new AppException(ErrorCode.VERIFICATION_FAILED, failure);
    }
    await this.db.$transaction(async (tx) => {
      // 探测期间挑战可能过期或被新挑战替换：与生成操作持同一把锁，取得锁之后按当前时间判断
      await lockHost(tx, agent.developerId, host);
      const lockedAt = new Date();
      const done = await tx.hostVerification.updateMany({
        where: { id: pending.id, status: 'PENDING', expiresAt: { gt: lockedAt } },
        data: {
          status: 'VERIFIED',
          verifiedAt: lockedAt,
          validUntil: new Date(lockedAt.getTime() + VERIFICATION_VALID_DAYS * DAY_MS),
          lastCheckedAt: lockedAt,
          lastError: null,
          evidence: {
            method: toMethod(pending.method),
            location: where,
            valueSha256: createHash('sha256').update(pending.challengeValue).digest('hex'),
          },
        },
      });
      if (done.count !== 1) {
        // 并发的另一次检查已完成验证：结果相同，直接返回
        const current = await tx.hostVerification.findUnique({ where: { id: pending.id } });
        if (current?.status === 'VERIFIED') return;
        throw new AppException(
          ErrorCode.CHALLENGE_EXPIRED,
          '验证挑战已过期或已被新的挑战替换，请重新生成',
        );
      }
      await this.audit.record(
        {
          actorId: user.id,
          action: 'host_verification.verify',
          resourceType: 'host_verification',
          resourceId: pending.id,
          metadata: { agentId, host, method: toMethod(pending.method) },
        },
        tx,
      );
    });
    return this.view(agent.developerId, host);
  }
}
