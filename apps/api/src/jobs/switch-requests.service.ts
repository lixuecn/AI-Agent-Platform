import { Injectable } from '@nestjs/common';
import { ErrorCode, type SwitchRequestView } from '@agent-studio/contracts';
import { failover } from '@agent-studio/database';
import type { AuthUser } from '../auth/auth.types.js';
import { AppException } from '../common/errors/app-exception.js';
import { PrismaService } from '../infra/prisma.service.js';
import { JobsService } from './jobs.service.js';

/**
 * 21 切换确认（REQ-003）：任务发布者查看、确认或拒绝切换请求。确认/拒绝幂等（同一动作重复提交返回当前结果），
 * 规则在 database failover 仓储（Run 行锁 + 条件更新）。
 */
@Injectable()
export class SwitchRequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
  ) {}

  async list(user: AuthUser, runId: string): Promise<SwitchRequestView[]> {
    const run = await this.prisma.client.run.findUnique({
      where: { id: runId },
      select: { job: { select: { ownerId: true } } },
    });
    if (!run || run.job.ownerId !== user.id)
      throw new AppException(ErrorCode.NOT_FOUND, '资源不存在');
    // 同一可重复读快照内读取节点价格与冻结额，补冻结额不会跨提交时刻计算（CR21 F-01）
    return this.prisma.client.$transaction((tx) => failover.listSwitchRequests(tx, runId), {
      isolationLevel: 'RepeatableRead',
    });
  }

  async resolve(
    user: AuthUser,
    requestId: string,
    action: 'confirm' | 'reject',
    expectedExtraHoldCredits?: number,
  ): Promise<SwitchRequestView> {
    const { view, runId } = await failover.resolveSwitchRequest(this.prisma.client, {
      requestId,
      userId: user.id,
      action,
      expectedExtraHoldCredits,
    });
    await this.jobs.notify(runId);
    return view;
  }
}
