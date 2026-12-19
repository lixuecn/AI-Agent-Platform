import { timingSafeEqual } from 'node:crypto';
import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { CSRF_COOKIE, CSRF_HEADER, ErrorCode } from '@agent-studio/contracts';
import { AppException } from '../common/errors/app-exception.js';
import type { AuthUser } from './auth.types.js';
import { SKIP_CSRF } from './decorators.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * CSRF 双提交 Cookie（02 REQ-002.04）：已登录用户的非安全方法请求，
 * 要求 X-CSRF-Token 与 csrf_token Cookie 一致。未登录请求没有可被冒用的会话，不校验。
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    const req = context.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    if (SAFE_METHODS.has(req.method) || !req.user) return true;
    if (
      this.reflector.getAllAndOverride<boolean>(SKIP_CSRF, [
        context.getHandler(),
        context.getClass(),
      ])
    )
      return true;

    const cookie = req.cookies?.[CSRF_COOKIE] as string | undefined;
    const header = req.headers[CSRF_HEADER.toLowerCase()];
    const value = Array.isArray(header) ? header[0] : header;
    if (!cookie || !value || !safeEqual(cookie, value)) {
      throw new AppException(ErrorCode.CSRF_INVALID, '请求已失效，请刷新页面后重试');
    }
    return true;
  }
}
