import { Injectable } from '@nestjs/common';
import {
  type AdminUserDetail,
  type AdminUserQuery,
  type AdminUserView,
  ErrorCode,
  type Paginated,
} from '@agent-studio/contracts';
import type { Prisma } from '@agent-studio/database';
import { AppException } from '../common/errors/app-exception.js';
import { PrismaService } from '../infra/prisma.service.js';

const USER_SELECT = {
  id: true,
  email: true,
  nickname: true,
  roles: true,
  status: true,
  createdAt: true,
  developerProfile: { select: { status: true } },
} as const satisfies Prisma.UserSelect;

type UserRow = Prisma.UserGetPayload<{ select: typeof USER_SELECT }>;

/** 字段白名单：不含密码哈希、头像对象键等内部字段 */
function toView(u: UserRow): AdminUserView {
  return {
    id: u.id,
    email: u.email,
    nickname: u.nickname,
    roles: u.roles,
    status: u.status,
    developerStatus: u.developerProfile?.status ?? null,
    createdAt: u.createdAt.toISOString(),
  };
}

/** 18 DES-002 用户查询（停用/启用复用 02 UserAdminService）。 */
@Injectable()
export class AdminUsersService {
  constructor(private readonly prisma: PrismaService) {}

  async list(q: AdminUserQuery): Promise<Paginated<AdminUserView>> {
    const db = this.prisma.client;
    const where: Prisma.UserWhereInput = {
      ...(q.keyword
        ? {
            OR: [
              { email: { contains: q.keyword, mode: 'insensitive' } },
              { nickname: { contains: q.keyword, mode: 'insensitive' } },
            ],
          }
        : {}),
      ...(q.role ? { roles: { has: q.role } } : {}),
      ...(q.status ? { status: q.status } : {}),
    };
    const [total, rows] = await Promise.all([
      db.user.count({ where }),
      db.user.findMany({
        where,
        select: USER_SELECT,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
    ]);
    return { total, page: q.page, pageSize: q.pageSize, items: rows.map(toView) };
  }

  async detail(id: string): Promise<AdminUserDetail> {
    const db = this.prisma.client;
    const u = await db.user.findUnique({ where: { id }, select: USER_SELECT });
    if (!u) throw new AppException(ErrorCode.NOT_FOUND, '用户不存在');
    const [acc, jobCount, agentCount] = await Promise.all([
      db.creditAccount.findUnique({
        where: { userId: id },
        select: { available: true, held: true },
      }),
      db.job.count({ where: { ownerId: id } }),
      db.agent.count({ where: { developerId: id } }),
    ]);
    return { ...toView(u), credits: acc, jobCount, agentCount };
  }
}
