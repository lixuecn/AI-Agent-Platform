import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
  SetMetadata,
  UseInterceptors,
  applyDecorators,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { Observable } from 'rxjs';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from './auth.types.js';
import { Roles } from './decorators.js';

const ADMIN_ACCESS_REASON = 'auth:adminAccessReason';

/** 管理员跨用户访问接口时写审计日志（02 REQ-005.02）。 */
@Injectable()
export class AdminAccessInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AuditService,
  ) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const reason = this.reflector.get<string>(ADMIN_ACCESS_REASON, context.getHandler());
    const req = context.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    if (reason && req.user) {
      await this.audit.record({
        actorId: req.user.id,
        action: 'admin.access',
        resourceType: 'route',
        resourceId: `${req.method} ${req.route?.path ?? req.path}`,
        metadata: { reason, params: req.params },
      });
    }
    return next.handle();
  }
}

/** 标注管理员接口：要求 ADMIN 角色，并在每次访问时写审计。 */
export const AdminAccess = (reason: string) =>
  applyDecorators(
    Roles('ADMIN'),
    SetMetadata(ADMIN_ACCESS_REASON, reason),
    UseInterceptors(AdminAccessInterceptor),
  );
