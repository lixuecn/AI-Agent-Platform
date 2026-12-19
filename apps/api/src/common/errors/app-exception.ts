import { ERROR_HTTP_STATUS, type ErrorCode, type ErrorDetail } from '@agent-studio/contracts';

/** 业务异常：携带机器可读 code，由全局过滤器转换为统一错误响应。 */
export class AppException extends Error {
  readonly status: number;

  constructor(
    readonly code: ErrorCode | string,
    message: string,
    readonly details?: ErrorDetail[],
    status?: number,
  ) {
    super(message);
    this.name = 'AppException';
    this.status = status ?? ERROR_HTTP_STATUS[code as ErrorCode] ?? 500;
  }
}
