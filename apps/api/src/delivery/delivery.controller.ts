import { Controller, Get, Headers, Param, ParseUUIDPipe, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { type ArtifactListView, ErrorCode } from '@agent-studio/contracts';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, Public, SkipSession } from '../auth/decorators.js';
import { AppException } from '../common/errors/app-exception.js';
import { ArtifactsService } from './artifacts.service.js';
import { parseCursor, RunStreamService } from './run-stream.service.js';

const uuid = () =>
  new ParseUUIDPipe({
    exceptionFactory: () => new AppException(ErrorCode.NOT_FOUND, '资源不存在'),
  });

const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/** 14：Run 事件流与产物列表（owner）。 */
@Controller('runs')
export class RunDeliveryController {
  constructor(
    private readonly stream: RunStreamService,
    private readonly artifacts: ArtifactsService,
  ) {}

  /** SSE（REQ-002）：Last-Event-ID 或 after 续传。 */
  @Get(':id/events')
  async events(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid()) id: string,
    @Headers('last-event-id') lastEventId: string | undefined,
    @Query('after') after: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.stream.open(user, id, parseCursor(lastEventId, after), req, res);
  }

  @Get(':id/artifacts')
  list(@CurrentUser() user: AuthUser, @Param('id', uuid()) id: string): Promise<ArtifactListView> {
    return this.artifacts.list(user.id, id);
  }
}

/** 14 REQ-005.02：授权下载（平台代理读取，不暴露存储地址）。 */
@Controller('artifacts')
export class ArtifactsController {
  constructor(private readonly artifacts: ArtifactsService) {}

  /** 15：工作流下游服务读取上游产物：只凭短期签名，不解析平台会话；一律作为附件下载。 */
  @Get(':id/agent-content')
  @Public()
  @SkipSession()
  async agentContent(
    @Param('id', uuid()) id: string,
    @Query('exp') exp: unknown,
    @Query('sig') sig: unknown,
    @Res() res: Response,
  ): Promise<void> {
    const f = await this.artifacts.openForAgent(id, exp, sig);
    res.setHeader('Content-Type', f.mimeType);
    res.setHeader('Content-Length', String(f.size));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,
    );
    f.stream.on('error', () => res.destroy());
    res.on('close', () => f.stream.destroy());
    f.stream.pipe(res);
  }

  @Get(':id/download')
  async download(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid()) id: string,
    @Query('inline') inline: unknown,
    @Res() res: Response,
  ): Promise<void> {
    const f = await this.artifacts.open(user.id, id);
    // 只有图片可以 inline 预览；其余一律作为附件下载，且禁止浏览器嗅探与执行
    const disposition = inline === '1' && INLINE_TYPES.has(f.mimeType) ? 'inline' : 'attachment';
    res.setHeader('Content-Type', f.mimeType);
    res.setHeader('Content-Length', String(f.size));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
    );
    f.stream.on('error', () => res.destroy());
    // 客户端提前断开时销毁上游读取
    res.on('close', () => f.stream.destroy());
    f.stream.pipe(res);
  }
}
