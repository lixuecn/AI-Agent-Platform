/** 积分仓储的领域错误（03 DES-002）。api 将 code 映射为统一错误响应。 */
export type CreditsErrorCode =
  | 'INSUFFICIENT_CREDITS'
  | 'ACCOUNT_NOT_FOUND'
  | 'HOLD_NOT_FOUND'
  | 'LEDGER_NOT_FOUND'
  | 'INVALID_AMOUNT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'ADJUST_LIMIT_EXCEEDED'
  | 'NOT_REVERSIBLE'
  | 'PRICE_NOT_CONFIGURED'
  | 'HOLD_FINALIZED'
  | 'AGENT_VERSION_NOT_FOUND'
  | 'REWARD_NOT_FOUND';

export class CreditsError extends Error {
  constructor(
    public readonly code: CreditsErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'CreditsError';
  }
}

/** 验收、重做与评价（16）及未知结果核对（18）的领域错误。api 将 code 映射为统一错误响应。 */
export type AcceptanceErrorCode = 'NOT_FOUND' | 'INVALID_STATE' | 'CONFLICT' | 'FORBIDDEN';

export class AcceptanceError extends Error {
  constructor(
    public readonly code: AcceptanceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AcceptanceError';
  }
}
