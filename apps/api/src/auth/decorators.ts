import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Role } from '@agent-studio/contracts';
import type { AuthUser } from './auth.types.js';

export const IS_PUBLIC = 'auth:public';
export const SKIP_CSRF = 'auth:skipCsrf';
export const ROLES_KEY = 'auth:roles';
export const SKIP_SESSION = 'auth:skipSession';

/** 公开接口：不要求登录（仍会解析会话，供 logout 等使用）。 */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** 完全不解析会话（健康检查：数据库故障时也要走到带超时的依赖检查并返回 503）。 */
export const SkipSession = () => SetMetadata(SKIP_SESSION, true);

/** 跳过 CSRF 校验（登录、注册：此时还没有会话）。 */
export const SkipCsrf = () => SetMetadata(SKIP_CSRF, true);

/** 需要任一指定角色，否则 403。 */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);

/** 注入当前登录用户。 */
export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthUser | undefined => {
    return ctx.switchToHttp().getRequest<{ user?: AuthUser }>().user;
  },
);
