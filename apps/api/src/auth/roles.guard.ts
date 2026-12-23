import { type CanActivate, type ExecutionContext, Injectable, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ErrorCode, type Role } from '@agent-studio/contracts';
import { recordForbidden } from '../admin/admin-action.js';
import { AuditService } from '../audit/audit.service.js';
import { AppException } from '../common/errors/app-exception.js';
import { RedisService } from '../infra/redis.service.js';
import type { AuthUser } from './auth.types.js';
import { ROLES_KEY } from './decorators.js';

/** 角色守卫（02 REQ-005.01）：接口声明的角色任一满足即可，否则 403。 */
@Injectable()
export class RolesGuard implements CanActivate {
  private readonly logger = new Logger(RolesGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AuditService,
    private readonly redis: RedisService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const required = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required || required.length === 0) return true;
    const user = context.switchToHttp().getRequest<{ user?: AuthUser }>().user;
    if (!user) throw new AppException(ErrorCode.UNAUTHENTICATED, '请先登录');
    if (!required.some((r) => user.roles.includes(r))) {
      // 18：管理接口的越权尝试写审计（CR I-02）；审计失败不改变 403 结果
      await recordForbidden(this.reflector, this.audit, this.redis.client, context).catch(
        (e: unknown) => this.logger.error({ err: e }, '越权审计写入失败'),
      );
      throw new AppException(ErrorCode.FORBIDDEN, '没有权限执行此操作');
    }
    return true;
  }
}
