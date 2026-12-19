import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ErrorCode, type Role } from '@agent-studio/contracts';
import { AppException } from '../common/errors/app-exception.js';
import type { AuthUser } from './auth.types.js';
import { ROLES_KEY } from './decorators.js';

/** 角色守卫（02 REQ-005.01）：接口声明的角色任一满足即可，否则 403。 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required || required.length === 0) return true;
    const user = context.switchToHttp().getRequest<{ user?: AuthUser }>().user;
    if (!user) throw new AppException(ErrorCode.UNAUTHENTICATED, '请先登录');
    if (!required.some((r) => user.roles.includes(r)))
      throw new AppException(ErrorCode.FORBIDDEN, '没有权限执行此操作');
    return true;
  }
}
