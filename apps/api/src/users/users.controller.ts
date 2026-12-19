import {
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import multer from 'multer';
import {
  AVATAR_MAX_BYTES,
  changePasswordSchema,
  ErrorCode,
  updateProfileSchema,
  type UserSummary,
} from '@agent-studio/contracts';
import { AuthService } from '../auth/auth.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, Public, SkipSession } from '../auth/decorators.js';
import { CreditsService } from '../credits/credits.service.js';
import { AppException } from '../common/errors/app-exception.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { toUserSummary } from './user-summary.js';
import { UsersService } from './users.service.js';

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: AVATAR_MAX_BYTES, files: 1 },
}).single('file');

/** multer 的大小/字段错误统一转成 400 INVALID_FILE。 */
function parseAvatar(req: Request, res: Response): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    avatarUpload(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError) {
        const message =
          err.code === 'LIMIT_FILE_SIZE' ? '头像不能超过 2 MB' : '上传字段不正确，请使用 file 字段';
        reject(new AppException(ErrorCode.INVALID_FILE, message));
      } else if (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      } else {
        resolve((req as Request & { file?: { buffer: Buffer } }).file?.buffer);
      }
    });
  });
}

/** 当前账户（02 REQ-004）。 */
@Controller('users')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly auth: AuthService,
    private readonly credits: CreditsService,
  ) {}

  @Get('me')
  async me(@CurrentUser() user: AuthUser): Promise<UserSummary> {
    // 03 REQ-007.01：个人中心显示可用积分
    return { ...toUserSummary(user), availableCredits: await this.credits.availableOf(user.id) };
  }

  @Patch('me')
  async updateMe(
    @CurrentUser() user: AuthUser,
    @ZodBody(updateProfileSchema) body: { nickname: string },
  ): Promise<UserSummary> {
    return toUserSummary(await this.users.updateNickname(user.id, body.nickname));
  }

  @Put('me/password')
  @HttpCode(204)
  async changePassword(
    @CurrentUser() user: AuthUser,
    @ZodBody(changePasswordSchema) body: { currentPassword: string; newPassword: string },
  ): Promise<void> {
    await this.auth.changePassword(user, body);
  }

  @Post('me/avatar')
  @HttpCode(200)
  async uploadAvatar(
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<UserSummary> {
    const buffer = await parseAvatar(req, res);
    return toUserSummary(await this.users.updateAvatar(user.id, buffer));
  }

  /** 公开读取头像（只返回图片，不暴露其他信息）。 */
  @Get(':id/avatar')
  @Public()
  // 公开缓存的响应绝不能带会话续期的 Set-Cookie（共享缓存会把会话回放给其他人）
  @SkipSession()
  async avatar(@Param('id', new ParseUUIDPipe()) id: string, @Res() res: Response): Promise<void> {
    const { buffer, mime } = await this.users.readAvatar(id);
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(buffer);
  }
}
