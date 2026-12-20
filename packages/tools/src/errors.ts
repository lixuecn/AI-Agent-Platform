import { ToolErrorCode } from '@agent-studio/contracts';

export { ToolErrorCode };

/** 工具执行错误。retryable 供运行时决定是否重试（超时、供应商 5xx 可重试；授权、参数错误不可重试）。 */
export class ToolError extends Error {
  constructor(
    public readonly code: ToolErrorCode,
    message: string,
    public readonly retryable = false,
    public readonly details?: { path: string; message: string }[],
  ) {
    super(message);
    this.name = 'ToolError';
  }
}
