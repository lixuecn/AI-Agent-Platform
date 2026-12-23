import { Injectable } from '@nestjs/common';
import { ErrorCode } from '@agent-studio/contracts';
import { AuditService } from '../audit/audit.service.js';
import { SessionService } from '../auth/session.service.js';
import { AppException } from '../common/errors/app-exception.js';
import { PrismaService } from '../infra/prisma.service.js';

/** 账户停用/启用（02 REQ-006）。管理后台接口见 18（admin-users.controller）。 */
@Injectable()
export class UserAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
  ) {}

  async disableUser(userId: string, actorId: string, reason: string): Promise<void> {
    if (userId === actorId) throw new AppException(ErrorCode.CONFLICT, '不能停用自己的账户');
    await this.prisma.client.$transaction(
      async (tx) => {
        const target = await tx.user.findUnique({ where: { id: userId } });
        if (!target) throw new AppException(ErrorCode.NOT_FOUND, '用户不存在');
        if (target.status === 'DISABLED') return;
        if (target.roles.includes('ADMIN')) {
          const otherAdmins = await tx.user.count({
            where: { id: { not: userId }, status: 'ACTIVE', roles: { has: 'ADMIN' } },
          });
          if (otherAdmins === 0)
            throw new AppException(ErrorCode.CONFLICT, '不能停用最后一个管理员');
        }
        await tx.user.update({ where: { id: userId }, data: { status: 'DISABLED' } });
        const revoked = await this.sessions.revokeAll(userId, { tx });
        await this.audit.record(
          {
            actorId,
            action: 'user.disable',
            resourceType: 'user',
            resourceId: userId,
            metadata: { reason, revokedSessions: revoked },
          },
          tx,
        );
      },
      { isolationLevel: 'Serializable' },
    ); // 防止并发停用导致没有可用管理员
  }

  async enableUser(userId: string, actorId: string, reason?: string): Promise<void> {
    await this.prisma.client.$transaction(async (tx) => {
      const target = await tx.user.findUnique({ where: { id: userId } });
      if (!target) throw new AppException(ErrorCode.NOT_FOUND, '用户不存在');
      if (target.status === 'ACTIVE') return;
      await tx.user.update({ where: { id: userId }, data: { status: 'ACTIVE' } });
      await this.audit.record(
        {
          actorId,
          action: 'user.enable',
          resourceType: 'user',
          resourceId: userId,
          metadata: reason ? { reason } : {},
        },
        tx,
      );
    });
  }
}
