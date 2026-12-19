import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { ErrorCode, SESSION_COOKIE } from '@agent-studio/contracts';
import { AppException } from '../common/errors/app-exception.js';
import { ENV, type Env } from '../config/env.js';
import type { AuthUser } from './auth.types.js';
import { setAuthCookies } from './cookies.js';
import { IS_PUBLIC, SKIP_SESSION } from './decorators.js';
import { SessionService } from './session.service.js';

/** 全局会话守卫（02 DES-002）：解析 sid Cookie → req.user；非公开接口未登录返回 401。 */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(SKIP_SESSION, targets)) return true;
    const req = context.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    const res = context.switchToHttp().getResponse<Response>();
    const token = req.cookies?.[SESSION_COOKIE] as string | undefined;

    if (token) {
      const resolved = await this.sessions.resolve(token);
      if (resolved) {
        req.user = resolved.user;
        if (resolved.renewedUntil)
          setAuthCookies(res, token, resolved.renewedUntil, this.env.NODE_ENV === 'production');
      }
    }

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets);
    if (!isPublic && !req.user) throw new AppException(ErrorCode.UNAUTHENTICATED, '请先登录');
    return true;
  }
}
