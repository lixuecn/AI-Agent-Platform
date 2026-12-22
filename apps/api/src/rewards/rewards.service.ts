import { Injectable } from '@nestjs/common';
import type { DeveloperRewardsQuery, DeveloperRewardsView } from '@agent-studio/contracts';
import type { Prisma } from '@agent-studio/database';
import { PrismaService } from '../infra/prisma.service.js';

/**
 * 开发者贡献奖励查询（11 DES-003）。流水只按当前开发者过滤；
 * 响应只含来源服务、版本、任务与报价项 ID 和服务费，不含用户身份与任务内容（PRD §2）。
 */
@Injectable()
export class RewardsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(developerId: string, q: DeveloperRewardsQuery): Promise<DeveloperRewardsView> {
    const db = this.prisma.client;
    const where: Prisma.DeveloperRewardLedgerWhereInput = {
      developerId,
      ...(q.from || q.to
        ? {
            createdAt: {
              ...(q.from ? { gte: new Date(q.from) } : {}),
              ...(q.to ? { lte: new Date(q.to) } : {}),
            },
          }
        : {}),
    };
    const ranged = !!(q.from || q.to);
    const [account, granted, rangeGranted, total, rows] = await Promise.all([
      db.developerRewardAccount.findUnique({ where: { developerId } }),
      db.developerRewardLedger.aggregate({
        where: { developerId, type: 'GRANT' },
        _sum: { rewardPoints: true },
      }),
      // 17：筛选范围内的发放合计（与工作台“范围内奖励发放”同一口径，便于核对）
      ranged
        ? db.developerRewardLedger.aggregate({
            where: { ...where, type: 'GRANT' },
            _sum: { rewardPoints: true },
          })
        : null,
      db.developerRewardLedger.count({ where }),
      db.developerRewardLedger.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        include: { agent: { select: { name: true } } },
      }),
    ]);
    const versionIds = [
      ...new Set(rows.flatMap((r) => (r.agentVersionId ? [r.agentVersionId] : []))),
    ];
    const versions = versionIds.length
      ? await db.agentVersion.findMany({
          where: { id: { in: versionIds } },
          select: { id: true, version: true },
        })
      : [];
    const versionOf = new Map(versions.map((v) => [v.id, v.version]));
    return {
      // BIGINT 余额：奖励点数远小于 2^53，转为 number 安全
      balance: Number(account?.balance ?? 0n),
      totalGranted: granted._sum.rewardPoints ?? 0,
      grantedInRange: rangeGranted ? (rangeGranted._sum.rewardPoints ?? 0) : null,
      total,
      page: q.page,
      pageSize: q.pageSize,
      items: rows.map((r) => ({
        id: r.id,
        type: r.type,
        points: r.rewardPoints,
        agentId: r.agentId,
        agentName: r.agent?.name ?? null,
        version: r.agentVersionId ? (versionOf.get(r.agentVersionId) ?? null) : null,
        jobId: r.jobId,
        quoteItemId: r.quoteItemId,
        serviceCredits: r.serviceCredits,
        // 只返回原因码；内部说明（reason）可能含争议细节，不对开发者返回
        reasonCode: r.reasonCode,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }
}
