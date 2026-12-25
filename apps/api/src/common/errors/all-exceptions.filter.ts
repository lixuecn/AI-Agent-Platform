import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { ZodError } from 'zod';
import { ERROR_HTTP_STATUS, ErrorCode, type ErrorResponse } from '@agent-studio/contracts';
import { AcceptanceError, CreditsError } from '@agent-studio/database';
import { resolveRequestId } from '../request-id.js';
import { AppException } from './app-exception.js';

const HTTP_CODE_MAP: Record<number, ErrorCode> = {
  400: ErrorCode.VALIDATION_FAILED,
  401: ErrorCode.UNAUTHENTICATED,
  402: ErrorCode.INSUFFICIENT_CREDITS,
  403: ErrorCode.FORBIDDEN,
  404: ErrorCode.NOT_FOUND,
  409: ErrorCode.CONFLICT,
  413: ErrorCode.VALIDATION_FAILED,
  429: ErrorCode.RATE_LIMITED,
  503: ErrorCode.SERVICE_UNAVAILABLE,
};

const DEFAULT_MESSAGES: Partial<Record<string, string>> = {
  VALIDATION_FAILED: '请求参数不合法',
  UNAUTHENTICATED: '请先登录',
  FORBIDDEN: '没有权限执行此操作',
  NOT_FOUND: '资源不存在',
  CONFLICT: '资源冲突',
  RATE_LIMITED: '请求过于频繁，请稍后重试',
  SERVICE_UNAVAILABLE: '服务暂时不可用',
  INTERNAL_ERROR: '服务器内部错误',
};

function isPrismaUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

/** 积分仓储错误 → 统一错误码（03）。仓储错误信息为中文且不含内部细节，可直接返回。 */
const CREDITS_ERROR_MAP: Record<CreditsError['code'], ErrorCode> = {
  INSUFFICIENT_CREDITS: ErrorCode.INSUFFICIENT_CREDITS,
  ACCOUNT_NOT_FOUND: ErrorCode.NOT_FOUND,
  HOLD_NOT_FOUND: ErrorCode.NOT_FOUND,
  LEDGER_NOT_FOUND: ErrorCode.NOT_FOUND,
  INVALID_AMOUNT: ErrorCode.VALIDATION_FAILED,
  ADJUST_LIMIT_EXCEEDED: ErrorCode.VALIDATION_FAILED,
  IDEMPOTENCY_CONFLICT: ErrorCode.CONFLICT,
  NOT_REVERSIBLE: ErrorCode.CONFLICT,
  PRICE_NOT_CONFIGURED: ErrorCode.PRICE_NOT_CONFIGURED,
  HOLD_FINALIZED: ErrorCode.CONFLICT,
  AGENT_VERSION_NOT_FOUND: ErrorCode.NOT_FOUND,
  REWARD_NOT_FOUND: ErrorCode.NOT_FOUND,
};

/** 验收与评价错误 → 统一错误码（16）。 */
const ACCEPTANCE_ERROR_MAP: Record<AcceptanceError['code'], ErrorCode> = {
  NOT_FOUND: ErrorCode.NOT_FOUND,
  INVALID_STATE: ErrorCode.INVALID_STATE,
  CONFLICT: ErrorCode.CONFLICT,
  FORBIDDEN: ErrorCode.FORBIDDEN,
};

function mapCreditsError(err: CreditsError): { code: ErrorCode; status: number } {
  const code = CREDITS_ERROR_MAP[err.code] ?? ErrorCode.INTERNAL_ERROR;
  return { code, status: ERROR_HTTP_STATUS[code] };
}

/** 统一错误响应（01 REQ-002.03）：不返回堆栈、SQL 或密钥。 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exceptions');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request & { id?: string }>();
    const res = ctx.getResponse<Response>();
    // 请求体解析失败等情况可能早于 pino 中间件分配 ID，这里兜底生成并回写响应头
    let requestId = String(req.id ?? res.getHeader('X-Request-Id') ?? '');
    if (!requestId) {
      requestId = resolveRequestId(req.headers?.['x-request-id']);
      if (!res.headersSent) res.setHeader('X-Request-Id', requestId);
    }

    let status = 500;
    let body: Omit<ErrorResponse, 'requestId'>;

    if (exception instanceof AppException) {
      status = exception.status;
      body = { code: exception.code, message: exception.message, details: exception.details };
    } else if (exception instanceof ZodError) {
      status = 400;
      body = {
        code: ErrorCode.VALIDATION_FAILED,
        message: DEFAULT_MESSAGES.VALIDATION_FAILED!,
        details: exception.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      };
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const code =
        HTTP_CODE_MAP[status] ??
        (status >= 500 ? ErrorCode.INTERNAL_ERROR : ErrorCode.VALIDATION_FAILED);
      body = { code, message: DEFAULT_MESSAGES[code] ?? '请求失败' };
    } else if (exception instanceof CreditsError) {
      const mapped = mapCreditsError(exception);
      status = mapped.status;
      body = { code: mapped.code, message: exception.message };
    } else if (exception instanceof AcceptanceError) {
      const code = ACCEPTANCE_ERROR_MAP[exception.code];
      status = ERROR_HTTP_STATUS[code];
      body = { code, message: exception.message };
    } else if (isPrismaUniqueViolation(exception)) {
      status = 409;
      body = { code: ErrorCode.CONFLICT, message: DEFAULT_MESSAGES.CONFLICT! };
    } else {
      body = { code: ErrorCode.INTERNAL_ERROR, message: DEFAULT_MESSAGES.INTERNAL_ERROR! };
    }

    if (status >= 500) {
      this.logger.error({ err: exception, requestId }, 'unhandled error');
    }
    // 错误响应一律禁止缓存：Chrome 对不带缓存头的 410 会按永久有效缓存，临时错误（如产物文件暂不可读）
    // 修复后浏览器仍不再请求，图片一直显示失败（2026-12-24 本地联调实测）
    if (!res.headersSent) res.setHeader('Cache-Control', 'no-store');
    res.status(status).json({ ...body, requestId } satisfies ErrorResponse);
  }
}
