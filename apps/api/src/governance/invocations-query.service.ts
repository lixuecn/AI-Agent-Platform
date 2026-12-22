import { Injectable } from '@nestjs/common';
import {
  type AgentInvocationStatus,
  type DeveloperInvocationListView,
  type DeveloperInvocationQuery,
  ErrorCode,
} from '@agent-studio/contracts';
import type { Prisma } from '@agent-studio/database';
import { AppException } from '../common/errors/app-exception.js';
import { PrismaService } from '../infra/prisma.service.js';

interface Cursor {
  t: string;
  id: string;
}
/** 显示错误码的状态：等待重试（本次重试的原因）与失败、结果不明、取消的终态 */
const ERROR_VISIBLE = new Set<string>(['RETRY_WAIT', 'FAILED', 'UNKNOWN', 'CANCELLED']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeCursor(raw?: string): Cursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Cursor;
    if (
      typeof c?.t === 'string' &&
      typeof c.id === 'string' &&
      UUID.test(c.id) &&
      !Number.isNaN(Date.parse(c.t)) &&
      new Date(c.t).toISOString() === c.t
    )
      return c;
  } catch {
    // 落到下方统一错误
  }
  throw new AppException(ErrorCode.VALIDATION_FAILED, '分页游标无效，请从第一页重新查询');
}

/**
 * 开发者调用记录（10 REQ-004.02）：只列本人 Agent 的调用，只返回摘要字段，
 * 不含输入、输出、附件与用户身份。他人的 agentId 与不存在一样返回空列表。
 */
@Injectable()
export class InvocationsQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(userId: string, q: DeveloperInvocationQuery): Promise<DeveloperInvocationListView> {
    const cursor = decodeCursor(q.cursor);
    const and: Prisma.AgentInvocationWhereInput[] = [
      // 归属以 Agent 的开发者为准（版本属于 Agent，Agent 不可转让）
      { agentVersion: { agent: { developerId: userId } } },
      // 未外发的调用（PREPARED 等）对服务方不可见
      { attemptCount: { gt: 0 } },
    ];
    // 筛选与返回的 Agent 都以版本所属为准，与归属判断一致（17 CR G3-1：不用冗余的 agentId 列）
    if (q.agentId) and.push({ agentVersion: { agentId: q.agentId } });
    if (q.status) and.push({ status: q.status });
    if (q.from || q.to)
      and.push({
        createdAt: {
          ...(q.from ? { gte: new Date(q.from) } : {}),
          ...(q.to ? { lte: new Date(q.to) } : {}),
        },
      });
    // 总数按同样的筛选条件、不含游标（17：与工作台卡片一致）
    const total = await this.prisma.client.agentInvocation.count({ where: { AND: [...and] } });
    if (cursor)
      and.push({
        OR: [
          { createdAt: { lt: new Date(cursor.t) } },
          { createdAt: new Date(cursor.t), id: { lt: cursor.id } },
        ],
      });
    const rows = await this.prisma.client.agentInvocation.findMany({
      where: { AND: and },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      select: {
        id: true,
        status: true,
        attemptCount: true,
        createdAt: true,
        finishedAt: true,
        errorCode: true,
        agentVersion: { select: { version: true, agent: { select: { id: true, name: true } } } },
      },
    });
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((i) => ({
        id: i.id,
        agentId: i.agentVersion.agent.id,
        agentName: i.agentVersion.agent.name,
        version: i.agentVersion.version,
        status: i.status as AgentInvocationStatus,
        attemptCount: i.attemptCount,
        createdAt: i.createdAt.toISOString(),
        finishedAt: i.finishedAt?.toISOString() ?? null,
        durationMs: i.finishedAt ? i.finishedAt.getTime() - i.createdAt.getTime() : null,
        // 错误码只对未成功的调用有意义：重试成功后保留在调用上的是此前尝试的错误（CR G2-08）
        errorCode: ERROR_VISIBLE.has(i.status) ? i.errorCode : null,
      })),
      nextCursor:
        rows.length > q.limit && last
          ? Buffer.from(JSON.stringify({ t: last.createdAt.toISOString(), id: last.id })).toString(
              'base64url',
            )
          : null,
      total,
    };
  }
}
