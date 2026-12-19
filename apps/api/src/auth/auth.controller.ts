import { Controller, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  forgotPasswordSchema,
  loginSchema,
  registerSchema,
  resetPasswordSchema,
  SESSION_COOKIE,
  type UserSummary,
} from '@agent-studio/contracts';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { ENV, type Env } from '../config/env.js';
import { toUserSummary } from '../users/user-summary.js';
import { AuthService, type ClientMeta } from './auth.service.js';
import { clearAuthCookies, setAuthCookies } from './cookies.js';
import { Public, SkipCsrf } from './decorators.js';

function clientMeta(req: Request): ClientMeta {
  return { ip: req.ip, userAgent: req.headers['user-agent'] };
}

/** 注册、登录、退出、找回/重置密码（02 REQ-001 ~ REQ-003）。 */
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private get secureCookies(): boolean {
    return this.env.NODE_ENV === 'production';
  }

  @Post('register')
  @Public()
  @SkipCsrf()
  @HttpCode(201)
  async register(
    @ZodBody(registerSchema) body: { email: string; password: string; nickname?: string },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<UserSummary> {
    const { user, session } = await this.auth.register(body, clientMeta(req));
    setAuthCookies(res, session.token, session.expiresAt, this.secureCookies);
    return toUserSummary(user);
  }

  @Post('login')
  @Public()
  @SkipCsrf()
  @HttpCode(200)
  async login(
    @ZodBody(loginSchema) body: { email: string; password: string },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<UserSummary> {
    const { user, session } = await this.auth.login(body, clientMeta(req));
    setAuthCookies(res, session.token, session.expiresAt, this.secureCookies);
    return toUserSummary(user);
  }

  /** 未登录调用也返回 204。 */
  @Post('logout')
  @Public()
  @HttpCode(204)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.logout(req.cookies?.[SESSION_COOKIE] as string | undefined);
    clearAuthCookies(res, this.secureCookies);
  }

  @Post('password/forgot')
  @Public()
  @SkipCsrf()
  @HttpCode(202)
  async forgot(
    @ZodBody(forgotPasswordSchema) body: { email: string },
  ): Promise<{ accepted: true }> {
    this.auth.requestPasswordReset(body.email);
    return { accepted: true };
  }

  @Post('password/reset')
  @Public()
  @SkipCsrf()
  @HttpCode(204)
  async reset(
    @ZodBody(resetPasswordSchema) body: { token: string; newPassword: string },
  ): Promise<void> {
    await this.auth.resetPassword(body);
  }
}
