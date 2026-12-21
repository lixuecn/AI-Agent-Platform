import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import {
  type AttachmentView,
  type CreateJobRequest,
  type CreateJobResponse,
  createJobSchema,
  ErrorCode,
  IDEMPOTENCY_HEADER,
  idempotencyKeySchema,
  JOB_LIMITS,
  type JobDetailView,
  type JobListQuery,
  jobListQuerySchema,
  type JobListView,
  type QuoteRequestParsed,
  quoteRequestSchema,
  type QuoteView,
  type RunView,
} from '@agent-studio/contracts';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, Public, SkipSession } from '../auth/decorators.js';
import { AppException } from '../common/errors/app-exception.js';
import { ZodValidationPipe } from '../common/zod-validation.pipe.js';
import { AttachmentsService } from './attachments.service.js';
import { JobsQueryService } from './jobs-query.service.js';
import { JobsService } from './jobs.service.js';

const uuid = () =>
  new ParseUUIDPipe({
    exceptionFactory: () => new AppException(ErrorCode.NOT_FOUND, '资源不存在'),
  });

const retrySchema = z.object({ budgetCredits: z.number().int().min(0).max(10_000_000).optional() });

function idempotencyKey(raw: string | undefined): string {
  if (!raw)
    throw new AppException(ErrorCode.IDEMPOTENCY_KEY_REQUIRED, '缺少 Idempotency-Key 请求头');
  const r = idempotencyKeySchema.safeParse(raw);
  if (!r.success)
    throw new AppException(ErrorCode.VALIDATION_FAILED, r.error.issues[0]!.message, [
      { path: IDEMPOTENCY_HEADER, message: r.error.issues[0]!.message },
    ]);
  return r.data;
}

/** 任务（13 REQ-001/002/013/014）。 */
@Controller('jobs')
export class JobsController {
  constructor(
    private readonly jobs: JobsService,
    private readonly query: JobsQueryService,
  ) {}

  @Post('quote')
  @HttpCode(200)
  quote(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(quoteRequestSchema)) body: QuoteRequestParsed,
  ): Promise<QuoteView> {
    return this.jobs.quote(user, body);
  }

  @Post()
  @HttpCode(202)
  create(
    @CurrentUser() user: AuthUser,
    @Headers(IDEMPOTENCY_HEADER) key: string | undefined,
    @Body(new ZodValidationPipe(createJobSchema)) body: CreateJobRequest,
  ): Promise<CreateJobResponse> {
    return this.jobs.create(user, body, idempotencyKey(key));
  }

  @Post(':id/retry')
  @HttpCode(200)
  retry(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid()) id: string,
    @Headers(IDEMPOTENCY_HEADER) key: string | undefined,
    @Body(new ZodValidationPipe(retrySchema)) body: z.infer<typeof retrySchema>,
  ): Promise<QuoteView> {
    return this.jobs.retryQuote(user, id, body.budgetCredits, idempotencyKey(key));
  }

  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query(new ZodValidationPipe(jobListQuerySchema)) q: JobListQuery,
  ): Promise<JobListView> {
    return this.query.list(user.id, q);
  }

  @Get(':id')
  detail(@CurrentUser() user: AuthUser, @Param('id', uuid()) id: string): Promise<JobDetailView> {
    return this.query.detail(user.id, id);
  }
}

/** Run（13 REQ-009/014）。 */
@Controller('runs')
export class RunsController {
  constructor(
    private readonly jobs: JobsService,
    private readonly query: JobsQueryService,
  ) {}

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', uuid()) id: string): Promise<RunView> {
    return this.query.run(user.id, id);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@CurrentUser() user: AuthUser, @Param('id', uuid()) id: string) {
    return this.jobs.cancel(user, id);
  }
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: JOB_LIMITS.attachmentMaxBytes, files: 1 },
}).single('file');

function parseFile(req: Request, res: Response) {
  return new Promise<{ buffer: Buffer; originalname: string } | undefined>((resolve, reject) => {
    upload(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError)
        reject(
          new AppException(
            ErrorCode.INVALID_FILE,
            err.code === 'LIMIT_FILE_SIZE'
              ? '附件不能超过 10 MB'
              : '上传字段不正确，请使用 file 字段',
          ),
        );
      else if (err) reject(err instanceof Error ? err : new Error(String(err)));
      else resolve((req as Request & { file?: { buffer: Buffer; originalname: string } }).file);
    });
  });
}

/** 附件（13 REQ-003）。 */
@Controller('attachments')
export class AttachmentsController {
  constructor(private readonly attachments: AttachmentsService) {}

  @Post()
  @HttpCode(201)
  async upload(
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AttachmentView> {
    return this.attachments.upload(user.id, await parseFile(req, res));
  }

  /** 外部 Agent 读取：只凭短期签名，不需要也不解析平台会话。 */
  @Get(':id/content')
  @Public()
  @SkipSession()
  async content(
    @Param('id', uuid()) id: string,
    @Query('exp') exp: unknown,
    @Query('sig') sig: unknown,
    @Res() res: Response,
  ): Promise<void> {
    const f = await this.attachments.readSigned(id, exp, sig);
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Length', String(f.size));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(f.filename)}`,
    );
    f.stream.on('error', () => res.destroy());
    f.stream.pipe(res);
  }
}
