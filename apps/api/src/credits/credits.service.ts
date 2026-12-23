import { Inject, Injectable } from '@nestjs/common';
import {
  type CreditAccountSummary,
  type CreditLedgerEntry,
  type CreditLedgerQuery,
  type CreditUsageGroup,
  type CreditUsageQuery,
  type Paginated,
} from '@agent-studio/contracts';
import { credits, type Prisma } from '@agent-studio/database';
import { AuditService } from '../audit/audit.service.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../infra/prisma.service.js';

function createdAtRange(q: { from?: string; to?: string }): Prisma.DateTimeFilter | undefined {
  if (!q.from && !q.to) return undefined;
  return {
    ...(q.from ? { gte: new Date(q.from) } : {}),
    ...(q.to ? { lte: new Date(q.to) } : {}),
  };
}

/** 积分账户查询与管理员调整（03 DES-005）。所有查询只按当前用户过滤。 */
@Injectable()
export class CreditsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async account(userId: string): Promise<CreditAccountSummary> {
    const db = this.prisma.client;
    const [acc, settled] = await Promise.all([
      db.creditAccount.findUnique({ where: { userId } }),
      db.creditLedger.aggregate({ where: { userId, type: 'SETTLE' }, _sum: { deltaHeld: true } }),
    ]);
    return {
      available: acc?.available ?? 0,
      held: acc?.held ?? 0,
      totalConsumed: -(settled._sum.deltaHeld ?? 0),
    };
  }

  async availableOf(userId: string): Promise<number> {
    const acc = await this.prisma.client.creditAccount.findUnique({
      where: { userId },
      select: { available: true },
    });
    return acc?.available ?? 0;
  }

  async ledger(userId: string, q: CreditLedgerQuery): Promise<Paginated<CreditLedgerEntry>> {
    const where: Prisma.CreditLedgerWhereInput = {
      userId,
      ...(q.type ? { type: q.type } : {}),
      ...(createdAtRange(q) ? { createdAt: createdAtRange(q) } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.client.creditLedger.count({ where }),
      this.prisma.client.creditLedger.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
    ]);
    return {
      total,
      page: q.page,
      pageSize: q.pageSize,
      items: rows.map((r) => ({
        id: r.id,
        type: r.type,
        deltaAvailable: r.deltaAvailable,
        deltaHeld: r.deltaHeld,
        jobId: r.jobId,
        reason: r.reason,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  async usage(userId: string, q: CreditUsageQuery): Promise<CreditUsageGroup[]> {
    const where: Prisma.UsageRecordWhereInput = {
      userId,
      ...(createdAtRange(q) ? { createdAt: createdAtRange(q) } : {}),
    };
    const sum = { inputTokens: true, outputTokens: true, credits: true } as const;
    const toGroup = (
      key: string | null,
      g: { _count: { _all: number }; _sum: Record<keyof typeof sum, number | null> },
    ): CreditUsageGroup => ({
      key,
      calls: g._count._all,
      inputTokens: g._sum.inputTokens ?? 0,
      outputTokens: g._sum.outputTokens ?? 0,
      credits: g._sum.credits ?? 0,
    });
    const byCredits = (a: CreditUsageGroup, b: CreditUsageGroup) => b.credits - a.credits;
    if (q.groupBy === 'job') {
      const groups = await this.prisma.client.usageRecord.groupBy({
        by: ['jobId'],
        where,
        _count: { _all: true },
        _sum: sum,
      });
      return groups.map((g) => toGroup(g.jobId, g)).sort(byCredits);
    }
    const groups = await this.prisma.client.usageRecord.groupBy({
      by: ['provider', 'model'],
      where,
      _count: { _all: true },
      _sum: sum,
    });
    return groups
      .map((g) => toGroup(g.model ? `${g.provider}/${g.model}` : g.provider, g))
      .sort(byCredits);
  }

  /** 管理员调整（03 REQ-005.02）：调整流水与审计记录同一事务写入。接口与界面见 13。 */
  async adjust(input: {
    userId: string;
    delta: number;
    reason: string;
    actorId: string;
    businessKey: string;
  }) {
    return this.prisma.client.$transaction(async (tx) => {
      const { ledger: row, created } = await credits.adjust(tx, {
        ...input,
        maxAbs: this.env.CREDITS_ADMIN_ADJUST_MAX,
      });
      // 同一业务键的重试不重复写审计；created 交给管理接口标记重放（18 第 2 轮 R2-I02）
      if (!created) return { ledger: row, created };
      await this.audit.record(
        {
          actorId: input.actorId,
          action: 'credits.adjust',
          resourceType: 'credit_account',
          resourceId: input.userId,
          metadata: { delta: input.delta, reason: row.reason, ledgerId: row.id },
        },
        tx,
      );
      return { ledger: row, created };
    });
  }
}
